import React, { useState, useEffect, useRef } from 'react'
import { api, getWebSocketUrl, type FileMetadata } from '@/lib/api'
import { cryptoEngine, type DerivedKeyObj } from '@/lib/crypto'
import { compressor } from '@/lib/compress'
import { soundEngine } from '@/lib/sound'
import { WebRtcPeerManager } from '@/lib/webrtc'
import { ZipArchiver } from '@/lib/zip'
import { useWakeLock } from '@/lib/useWakeLock'
import { TransferTelemetryChart } from './TransferTelemetryChart'
import { MediaPreviewModal, type MediaPreviewItem } from './MediaPreviewModal'
import { detectFileTypeCategory } from '@/lib/fileCategories'
import {
  FileIcon,
  ShieldCheckIcon,
  CheckCircleIcon,
  WarningCircleIcon,
  FlameIcon,
  ArrowsClockwiseIcon,
  DownloadSimpleIcon,
  ArchiveIcon,
  EyeIcon,
  CopyIcon,
  CheckIcon,
  ImageIcon,
  VideoCameraIcon,
  MusicNotesIcon,
  CodeIcon,
  ChatCircleTextIcon,
} from '@phosphor-icons/react'
import { LiveScreenViewer } from './LiveScreenViewer'

interface ReceivedFileItem {
  metadata: FileMetadata
  blobUrl: string
  blob: Blob
  verified: boolean
}

const extractPinCode = (text: string): string => {
  const match = /\b\d{6}\b/.exec(text)
  if (match) return match[0]
  return text.replace(/\D/g, '').slice(0, 6)
}

const formatEta = (seconds: number): string => {
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

const PIN_SLOT_IDS = ['slot-pin-0', 'slot-pin-1', 'slot-pin-2', 'slot-pin-3', 'slot-pin-4', 'slot-pin-5'] as const

async function downloadAndDecryptChunk(
  sessionId: string,
  fIdx: number,
  cIdx: number,
  keyObj: DerivedKeyObj,
  meta: FileMetadata,
  webrtcChunksRef: React.RefObject<Map<string, ArrayBuffer>>,
  chunkWaitersRef: React.RefObject<Map<string, (buf: ArrayBuffer) => void>>,
  rtcManagerRef: React.RefObject<WebRtcPeerManager | null>,
  wsRef?: React.RefObject<WebSocket | null>
): Promise<ArrayBuffer> {
  const chunkKey = `${fIdx}-${cIdx}`
  let chunkData: ArrayBuffer | undefined = webrtcChunksRef.current.get(chunkKey)

  if (chunkData) {
    // Release encrypted WebRTC chunk buffer immediately to prevent duplicate memory usage
    webrtcChunksRef.current.delete(chunkKey)
  } else {
    // Wait for incoming live chunk from peer (WebRTC or live WebSocket pipe) with generous timeout for large (100MB+) files
    chunkData = await new Promise<ArrayBuffer | undefined>((resolve) => {
      // 45-second generous inactivity timeout for large files / slower networks
      const timer = setTimeout(() => {
        chunkWaitersRef.current.delete(chunkKey)
        resolve(undefined)
      }, 45000)

      chunkWaitersRef.current.set(chunkKey, (buf) => {
        clearTimeout(timer)
        resolve(buf)
      })

      // Signal sender to stream chunks if channel is open
      if (rtcManagerRef.current?.isChannelOpen()) {
        rtcManagerRef.current.sendRequestChunks()
      } else if (wsRef?.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'REQUEST_WEBRTC_CHUNKS' }))
      }
    })

    if (!chunkData) {
      // Attempt selective retransmit via WebRTC or WebSocket before failing
      if (rtcManagerRef.current?.sendResendRequest(fIdx, cIdx)) {
        chunkData = await new Promise<ArrayBuffer | undefined>((res) => {
          const resendTimer = setTimeout(() => {
            chunkWaitersRef.current.delete(chunkKey)
            res(undefined)
          }, 8000)
          chunkWaitersRef.current.set(chunkKey, (buf) => {
            clearTimeout(resendTimer)
            res(buf)
          })
        })
      } else if (wsRef?.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({
          type: 'RESEND_CHUNK',
          payload: { fileIndex: fIdx, chunkIndex: cIdx },
        }))
        chunkData = await new Promise<ArrayBuffer | undefined>((res) => {
          const resendTimer = setTimeout(() => {
            chunkWaitersRef.current.delete(chunkKey)
            res(undefined)
          }, 8000)
          chunkWaitersRef.current.set(chunkKey, (buf) => {
            clearTimeout(resendTimer)
            res(buf)
          })
        })
      }
    }

    if (!chunkData) {
      // Fallback to backend HTTP relay with retry (for vault sessions or HTTP fallback)
      let attempt = 0
      let lastErr: unknown
      while (attempt < 3) {
        try {
          chunkData = await api.downloadFileChunk(sessionId, fIdx, cIdx)
          break
        } catch (err) {
          lastErr = err
          attempt++
          if (attempt < 3) {
            await new Promise((res) => setTimeout(res, attempt * 200))
          }
        }
      }
      if (!chunkData) {
        throw new Error(`Failed to receive chunk ${cIdx + 1}/${meta.totalChunks} for ${meta.fileName}: ${lastErr instanceof Error ? lastErr.message : 'Transfer interrupted'}`)
      }
    }
  }

  try {
    const dec = await cryptoEngine.decryptChunk(chunkData, keyObj, cIdx, meta.iv)
    return dec.buffer as ArrayBuffer
  } catch (decryptErr) {
    console.warn(`[Crypto] Chunk ${cIdx} tag verification failed. Requesting retransmission...`, decryptErr)
  }

  // Attempt selective retransmit via WebRTC or WebSocket
  let resendSent = false
  if (rtcManagerRef.current?.sendResendRequest(fIdx, cIdx)) {
    resendSent = true
  } else if (wsRef?.current?.readyState === WebSocket.OPEN) {
    wsRef.current.send(JSON.stringify({
      type: 'RESEND_CHUNK',
      payload: { fileIndex: fIdx, chunkIndex: cIdx },
    }))
    resendSent = true
  }

  if (resendSent) {
    const resentBuf = await new Promise<ArrayBuffer | undefined>((resolve) => {
      const timer = setTimeout(() => {
        chunkWaitersRef.current.delete(chunkKey)
        resolve(undefined)
      }, 8000)
      chunkWaitersRef.current.set(chunkKey, (buf) => {
        clearTimeout(timer)
        resolve(buf)
      })
    })

    if (resentBuf) {
      const dec = await cryptoEngine.decryptChunk(resentBuf, keyObj, cIdx, meta.iv)
      return dec.buffer as ArrayBuffer
    }
  }

  // Fallback download from backend HTTP relay with retry
  let attempt = 0
  let relayChunk: ArrayBuffer | null = null
  let relayErr: unknown
  while (attempt < 3) {
    try {
      relayChunk = await api.downloadFileChunk(sessionId, fIdx, cIdx)
      break
    } catch (err) {
      relayErr = err
      attempt++
      if (attempt < 3) {
        await new Promise((res) => setTimeout(res, attempt * 200))
      }
    }
  }
  if (!relayChunk) {
    throw new Error(`Decryption failed for chunk ${cIdx + 1}/${meta.totalChunks}: ${relayErr instanceof Error ? relayErr.message : 'Retransmission failed'}`)
  }
  const dec = await cryptoEngine.decryptChunk(relayChunk, keyObj, cIdx, meta.iv)
  return dec.buffer as ArrayBuffer
}

async function assembleDecryptedFile(
  meta: FileMetadata,
  decryptedChunks: ArrayBuffer[]
): Promise<ReceivedFileItem> {
  let blob: Blob
  if (meta.isCompressed) {
    const compressedBlob = new Blob(decryptedChunks)
    const rawBuffer = await compressedBlob.arrayBuffer()
    const decompressed = await compressor.decompressBuffer(rawBuffer)
    blob = new Blob([decompressed], {
      type: meta.mimeType || 'application/octet-stream',
    })
  } else {
    // Directly assemble single Blob from chunk slices without intermediate wrappers
    blob = new Blob(decryptedChunks, {
      type: meta.mimeType || 'application/octet-stream',
    })
  }

  // Release ArrayBuffer chunk references immediately so GC can reclaim RAM
  decryptedChunks.length = 0

  return {
    metadata: meta,
    blobUrl: URL.createObjectURL(blob),
    blob,
    verified: true,
  }
}

async function recordReceivedAuditLog(
  results: ReceivedFileItem[],
  burnAfterReading: boolean
): Promise<void> {
  for (const resItem of results) {
    const txId = cryptoEngine.generateSecureTxId()
    try {
      await api.recordAuditTransaction({
        id: txId,
        timestamp: Date.now(),
        direction: 'RECEIVED',
        fileName: resItem.metadata.fileName,
        fileSize: resItem.metadata.fileSize,
        totalChunks: resItem.metadata.totalChunks,
        sha256: resItem.metadata.sha256,
        cipher: 'AES-256-GCM / PBKDF2 (100k)',
        burned: burnAfterReading,
        isCompressed: !!resItem.metadata.isCompressed,
      })
    } catch {
      // Local logging non-fatal
    }
  }
}

interface ReceivePanelProps {
  selectedInterface?: import('@/lib/api').NetworkInterfaceDto | null
  onSessionJoined?: (sessionId: string, pin: string) => void
  onSwitchToSend?: () => void
}

export const ReceivePanel: React.FC<ReceivePanelProps> = ({
  selectedInterface,
  onSessionJoined,
  onSwitchToSend,
}) => {
  // 6-digit split PIN input state (MangoShare inspired)
  const [pinDigits, setPinDigits] = useState<string[]>(() => {
    if (typeof window !== 'undefined') {
      const urlParams = new URLSearchParams(window.location.search)
      const codeParam = urlParams.get('pin') || urlParams.get('code')
      if (codeParam?.length === 6) {
        return codeParam.split('')
      }
    }
    return ['', '', '', '', '', '']
  })

  const [pinInput, setPinInput] = useState(() => {
    if (typeof window !== 'undefined') {
      const urlParams = new URLSearchParams(window.location.search)
      const codeParam = urlParams.get('pin') || urlParams.get('code')
      if (codeParam?.length === 6) {
        return codeParam
      }
    }
    return ''
  })

  const inputRefs = useRef<(HTMLInputElement | null)[]>([])
  const [loading, setLoading] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [pastedNotice, setPastedNotice] = useState(false)

  // Joined Session
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [activePin, setActivePin] = useState<string | null>(null)
  const [batchMetadata, setBatchMetadata] = useState<FileMetadata[]>([])
  const [burnAfterReading, setBurnAfterReading] = useState(false)

  // Download & Decrypt state
  const [downloading, setDownloading] = useState(false)
  const [downloadPercent, setDownloadPercent] = useState(0)
  const [downloadEtaSeconds, setDownloadEtaSeconds] = useState<number | null>(null)
  const [statusText, setStatusText] = useState('')
  const [receivedFiles, setReceivedFiles] = useState<ReceivedFileItem[]>([])
  const [previewItem, setPreviewItem] = useState<MediaPreviewItem | null>(null)
  const [burnedNotice, setBurnedNotice] = useState(false)

  // Telemetry, WebRTC, and ZIP state
  const [isDirectP2p, setIsDirectP2p] = useState(false)
  const [downloadSpeedMbps, setDownloadSpeedMbps] = useState(0)
  const [transferredBytes, setTransferredBytes] = useState(0)
  const [currentChunkIndex, setCurrentChunkIndex] = useState(0)
  const [totalChunksCount, setTotalChunksCount] = useState(0)
  const [isZipping, setIsZipping] = useState(false)
  const [zipProgress, setZipProgress] = useState(0)
  const rtcManagerRef = useRef<WebRtcPeerManager | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const webrtcChunksRef = useRef<Map<string, ArrayBuffer>>(new Map())
  const chunkWaitersRef = useRef<Map<string, (buf: ArrayBuffer) => void>>(new Map())

  // Live Sharing state & refs
  const [remoteScreenStream, setRemoteScreenStream] = useState<MediaStream | null>(null)
  const [livePeerMessage, setLivePeerMessage] = useState<string | null>(null)
  const [liveAlert, setLiveAlert] = useState<string | null>(null)
  const [liveCopied, setLiveCopied] = useState(false)

  const sessionIdRef = useRef<string | null>(null)
  const activePinRef = useRef<string | null>(null)
  const burnAfterReadingRef = useRef<boolean>(false)
  const batchMetadataRef = useRef<FileMetadata[]>([])
  const isDownloadingRef = useRef<boolean>(false)

  useEffect(() => {
    sessionIdRef.current = sessionId
    activePinRef.current = activePin
    burnAfterReadingRef.current = burnAfterReading
    batchMetadataRef.current = batchMetadata
    isDownloadingRef.current = downloading
  }, [sessionId, activePin, burnAfterReading, batchMetadata, downloading])

  // Screen WakeLock API to prevent mobile phone sleep while receiving large files
  const { acquireWakeLock, releaseWakeLock } = useWakeLock(downloading)

  // Revoke Blob URLs when component unmounts to prevent memory leaks
  useEffect(() => {
    return () => {
      receivedFiles.forEach((item) => {
        try {
          URL.revokeObjectURL(item.blobUrl)
        } catch {
          // Ignored
        }
      })
      cryptoEngine.clearKeyCache()
    }
  }, [receivedFiles])

  const triggerDownloadAndDecrypt = React.useCallback(async (
    targetSessionId: string,
    targetPin: string,
    targetBatch: FileMetadata[],
    targetBurnAfterReading: boolean
  ) => {
    if (!targetSessionId || !targetPin || targetBatch.length === 0) return

    setDownloading(true)
    setDownloadPercent(0)
    setErrorMsg(null)
    setStatusText('Deriving cryptographic keys...')
    await acquireWakeLock()

    // Request direct WebRTC streaming if channel is active
    if (rtcManagerRef.current?.isChannelOpen()) {
      rtcManagerRef.current.sendRequestChunks()
    } else if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'REQUEST_WEBRTC_CHUNKS' }))
    }

    const totalChunksAllFiles = targetBatch.reduce((acc, m) => acc + (m.totalChunks || 1), 0)
    setTotalChunksCount(totalChunksAllFiles)
    let downloadedBytesTotal = 0
    let priorCompletedChunks = 0
    const startTime = Date.now()
    const DOWNLOAD_CONCURRENCY = 6
    let lastUiUpdateTs = 0

    const results: ReceivedFileItem[] = []

    try {
      for (let fIdx = 0; fIdx < targetBatch.length; fIdx++) {
        const meta = targetBatch[fIdx]
        setStatusText(`Downloading chunks for: ${meta.fileName}`)

        const keyObj = await cryptoEngine.deriveKey(targetPin, meta.salt)
        const totalChunks = meta.totalChunks || 1
        const decryptedChunks: ArrayBuffer[] = new Array(totalChunks)

        let nextChunkIdx = 0
        let completedChunksForFile = 0

        const downloadWorker = async () => {
          while (true) {
            const cIdx = nextChunkIdx++
            if (cIdx >= totalChunks) break

            const decryptedChunk = await downloadAndDecryptChunk(
              targetSessionId,
              fIdx,
              cIdx,
              keyObj,
              meta,
              webrtcChunksRef,
              chunkWaitersRef,
              rtcManagerRef,
              wsRef
            )

            decryptedChunks[cIdx] = decryptedChunk
            completedChunksForFile++
            downloadedBytesTotal += decryptedChunk.byteLength

            // Throttle React re-renders: on LAN a 2MB chunk can land every few ms
            const nowTs = Date.now()
            const isLastChunkOfFile = completedChunksForFile >= totalChunks
            if (!isLastChunkOfFile && nowTs - lastUiUpdateTs < 100) continue
            lastUiUpdateTs = nowTs

            setTransferredBytes(downloadedBytesTotal)
            setCurrentChunkIndex(completedChunksForFile)
            setStatusText(`Downloading & authenticating chunks (${completedChunksForFile}/${totalChunks}) - ${meta.fileName}`)

            const elapsedSec = (nowTs - startTime) / 1000
            if (elapsedSec > 0) {
              const speed = downloadedBytesTotal / (1024 * 1024) / elapsedSec
              setDownloadSpeedMbps(speed)
              const totalPayloadBytes = targetBatch.reduce((acc, m) => acc + (m.fileSize || 0), 0)
              const remainingBytes = Math.max(0, totalPayloadBytes - downloadedBytesTotal)
              if (speed > 0 && remainingBytes > 0) {
                setDownloadEtaSeconds(Math.max(1, Math.round(remainingBytes / (speed * 1024 * 1024))))
              }
            }

            const totalCompletedChunks = priorCompletedChunks + completedChunksForFile
            const totalProgress = Math.round(
              (totalCompletedChunks / totalChunksAllFiles) * 100
            )
            setDownloadPercent(Math.min(99, totalProgress))
          }
        }

        const workers = Array.from(
          { length: Math.min(DOWNLOAD_CONCURRENCY, totalChunks) },
          () => downloadWorker()
        )
        await Promise.all(workers)
        priorCompletedChunks += totalChunks

        setStatusText(`Assembling decrypted stream (${meta.fileName})...`)
        const receivedItem = await assembleDecryptedFile(meta, decryptedChunks)
        results.push(receivedItem)
      }

      setReceivedFiles(results)
      setDownloadPercent(100)
      setDownloadEtaSeconds(0)
      setDownloading(false)
      setStatusText('All files downloaded, decrypted & verified successfully!')
      soundEngine.transferComplete()

      await recordReceivedAuditLog(results, targetBurnAfterReading)

      // Notify completion & auto-burn
      const completeRes = await api.markTransferComplete(targetSessionId)
      if (completeRes.burned || targetBurnAfterReading) {
        setBurnedNotice(true)
      }
    } catch (err: unknown) {
      console.error(err)
      setDownloading(false)
      setErrorMsg(`Decryption failed: ${err instanceof Error ? err.message : 'Corrupted data or wrong PIN'}`)
      soundEngine.errorTone()
    } finally {
      await releaseWakeLock()
    }
  }, [acquireWakeLock, releaseWakeLock])

  const downloadNewlyAddedFiles = React.useCallback(async (
    targetSessionId: string,
    targetPin: string,
    newFiles: FileMetadata[],
    baseIndex: number
  ) => {
    if (!targetSessionId || !targetPin || newFiles.length === 0) return

    setDownloading(true)
    setErrorMsg(null)
    setStatusText(`Receiving ${newFiles.length} newly added file(s)...`)
    await acquireWakeLock()

    if (rtcManagerRef.current?.isChannelOpen()) {
      rtcManagerRef.current.sendRequestChunks()
    } else if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'REQUEST_WEBRTC_CHUNKS' }))
    }

    const totalNewChunks = newFiles.reduce((acc, m) => acc + (m.totalChunks || 1), 0)
    setTotalChunksCount((prev) => prev + totalNewChunks)
    let downloadedBytesTotal = 0
    let priorCompletedChunks = 0
    const startTime = Date.now()
    const DOWNLOAD_CONCURRENCY = 6

    const results: ReceivedFileItem[] = []

    try {
      for (let i = 0; i < newFiles.length; i++) {
        const meta = newFiles[i]
        const fIdx = baseIndex + i
        setStatusText(`Downloading chunks for: ${meta.fileName}`)

        const keyObj = await cryptoEngine.deriveKey(targetPin, meta.salt)
        const totalChunks = meta.totalChunks || 1
        const decryptedChunks: ArrayBuffer[] = new Array(totalChunks)

        let nextChunkIdx = 0
        let completedChunksForFile = 0

        const downloadWorker = async () => {
          while (true) {
            const cIdx = nextChunkIdx++
            if (cIdx >= totalChunks) break

            const decryptedChunk = await downloadAndDecryptChunk(
              targetSessionId,
              fIdx,
              cIdx,
              keyObj,
              meta,
              webrtcChunksRef,
              chunkWaitersRef,
              rtcManagerRef,
              wsRef
            )

            decryptedChunks[cIdx] = decryptedChunk
            completedChunksForFile++
            downloadedBytesTotal += decryptedChunk.byteLength
            setTransferredBytes((prev) => prev + decryptedChunk.byteLength)
            setCurrentChunkIndex(completedChunksForFile)
            setStatusText(`Downloading & authenticating chunks (${completedChunksForFile}/${totalChunks}) - ${meta.fileName}`)

            const elapsedSec = (Date.now() - startTime) / 1000
            if (elapsedSec > 0) {
              const speed = downloadedBytesTotal / (1024 * 1024) / elapsedSec
              setDownloadSpeedMbps(speed)
              const totalPayloadBytes = newFiles.reduce((acc, m) => acc + (m.fileSize || 0), 0)
              const remainingBytes = Math.max(0, totalPayloadBytes - downloadedBytesTotal)
              if (speed > 0 && remainingBytes > 0) {
                setDownloadEtaSeconds(Math.max(1, Math.round(remainingBytes / (speed * 1024 * 1024))))
              }
            }

            const totalCompletedChunks = priorCompletedChunks + completedChunksForFile
            const totalProgress = Math.round(
              (totalCompletedChunks / totalNewChunks) * 100
            )
            setDownloadPercent(Math.min(99, totalProgress))
          }
        }

        const workers = Array.from(
          { length: Math.min(DOWNLOAD_CONCURRENCY, totalChunks) },
          () => downloadWorker()
        )
        await Promise.all(workers)
        priorCompletedChunks += totalChunks

        setStatusText(`Assembling decrypted stream (${meta.fileName})...`)
        const receivedItem = await assembleDecryptedFile(meta, decryptedChunks)
        results.push(receivedItem)
      }

      setReceivedFiles((prev) => [...prev, ...results])
      setDownloadPercent(100)
      setDownloadEtaSeconds(0)
      setDownloading(false)
      setStatusText(`Live file(s) received & verified successfully! (${results.length} new)`)
      soundEngine.transferComplete()

      await recordReceivedAuditLog(results, burnAfterReadingRef.current)
    } catch (err: unknown) {
      console.error(err)
      setDownloading(false)
      setErrorMsg(`Live ingestion decryption failed: ${err instanceof Error ? err.message : 'Corrupted data or network drop'}`)
      soundEngine.errorTone()
    } finally {
      await releaseWakeLock()
    }
  }, [acquireWakeLock, releaseWakeLock])

  const handleIncomingBatchOffer = React.useCallback((incomingBatch: FileMetadata[]) => {
    setBatchMetadata((prevBatch) => {
      const existingKeys = new Set(prevBatch.map((m) => `${m.fileName}-${m.fileSize}`))
      const brandNew = incomingBatch.filter((m) => !existingKeys.has(`${m.fileName}-${m.fileSize}`))
      if (brandNew.length === 0) return prevBatch

      const updatedBatch = [...prevBatch, ...brandNew]
      soundEngine.peerConnect()
      setLiveAlert(`Sender added ${brandNew.length} new file(s) to live room!`)
      setTimeout(() => setLiveAlert(null), 5000)

      if (sessionIdRef.current && activePinRef.current) {
        void downloadNewlyAddedFiles(sessionIdRef.current, activePinRef.current, brandNew, prevBatch.length)
      }

      return updatedBatch
    })
  }, [downloadNewlyAddedFiles])

  const handleIncomingBatchOfferRef = useRef(handleIncomingBatchOffer)
  useEffect(() => {
    handleIncomingBatchOfferRef.current = handleIncomingBatchOffer
  }, [handleIncomingBatchOffer])

  const handleLookup = React.useCallback(async (lookupPin: string) => {
    const cleanPin = lookupPin.trim()
    if (cleanPin.length !== 6) {
      setErrorMsg('Please enter a 6-digit numeric PIN.')
      return
    }

    setLoading(true)
    setErrorMsg(null)
    setBurnedNotice(false)

    try {
      const session = await api.getSessionByPin(cleanPin)
      setSessionId(session.sessionId)
      setActivePin(cleanPin)
      const burn = !!session.burnAfterReading
      setBurnAfterReading(burn)

      let batch: FileMetadata[] = []
      if (session.fileBatch && session.fileBatch.length > 0) {
        batch = session.fileBatch
      } else if (session.fileMetadata?.fileName) {
        batch = [session.fileMetadata]
      }
      setBatchMetadata(batch)

      // Join the session
      await api.joinSession(session.sessionId, cleanPin)
      soundEngine.peerConnect()
      if (onSessionJoined) {
        onSessionJoined(session.sessionId, cleanPin)
      }

      // Auto-start download & decrypt pipeline immediately
      if (batch.length > 0) {
        void triggerDownloadAndDecrypt(session.sessionId, cleanPin, batch, burn)
      }
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Session not found or expired.')
      soundEngine.errorTone()
    } finally {
      setLoading(false)
    }
  }, [onSessionJoined, triggerDownloadAndDecrypt])

  // Auto-fill and lookup if URL contains pin or code
  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search)
    const codeParam = urlParams.get('pin') || urlParams.get('code')
    if (codeParam?.length === 6) {
      const timer = setTimeout(() => {
        void handleLookup(codeParam)
      }, 50)
      return () => clearTimeout(timer)
    }
  }, [handleLookup])

  // Digit Input Handlers for Split 6-Cell Box
  const handleDigitChange = (index: number, value: string) => {
    const clean = value.replace(/\D/g, '').slice(-1)
    const newDigits = [...pinDigits]
    newDigits[index] = clean
    setPinDigits(newDigits)
    const combined = newDigits.join('')
    setPinInput(combined)

    if (clean && index < 5) {
      inputRefs.current[index + 1]?.focus()
    }

    if (combined.length === 6 && !newDigits.includes('')) {
      void handleLookup(combined)
    }
  }

  const handleKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace' && !pinDigits[index] && index > 0) {
      inputRefs.current[index - 1]?.focus()
    }
  }

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    e.preventDefault()
    const text = e.clipboardData.getData('text')
    const code = extractPinCode(text)
    if (code.length === 6) {
      const digits = code.split('')
      setPinDigits(digits)
      setPinInput(code)
      inputRefs.current[5]?.focus()
      void handleLookup(code)
    }
  }

  const handlePasteFromClipboard = async () => {
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
        setErrorMsg('Clipboard reading is unsupported in this browser/context. Please type PIN.')
        return
      }
      const text = await navigator.clipboard.readText()
      const code = extractPinCode(text)
      if (code.length === 6) {
        const digits = code.split('')
        setPinDigits(digits)
        setPinInput(code)
        setPastedNotice(true)
        setTimeout(() => setPastedNotice(false), 2000)
        await handleLookup(code)
      } else {
        setErrorMsg('No 6-digit PIN found in clipboard.')
      }
    } catch {
      setErrorMsg('Could not read clipboard. Please type PIN.')
    }
  }

  // Setup WebRTC and WebSocket signaling when session is joined
  useEffect(() => {
    if (!sessionId || !activePin) {
      if (wsRef.current) wsRef.current.close()
      if (rtcManagerRef.current) rtcManagerRef.current.close()
      return
    }

    const rtc = new WebRtcPeerManager('receiver')
    rtcManagerRef.current = rtc

    rtc.onStateChange((state, stats) => {
      setIsDirectP2p(stats.isDirectP2p)
      if (stats.currentMbps > 0) {
        setDownloadSpeedMbps(stats.currentMbps)
      }
      if (state === 'CONNECTED') {
        rtc.sendRequestChunks()
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'REQUEST_WEBRTC_CHUNKS' }))
        }
      }
    })

    rtc.onChunkReceived((fileIndex, chunkIndex, buffer) => {
      const chunkKey = `${fileIndex}-${chunkIndex}`
      const waiter = chunkWaitersRef.current.get(chunkKey)
      if (waiter) {
        chunkWaitersRef.current.delete(chunkKey)
        waiter(buffer)
      } else {
        webrtcChunksRef.current.set(chunkKey, buffer)
      }
    })

    rtc.onRemoteStream((stream) => {
      setRemoteScreenStream(stream)
      if (stream) {
        soundEngine.peerConnect()
      }
    })

    rtc.onScreenShareStopped(() => {
      setRemoteScreenStream(null)
    })

    const wsUrl = getWebSocketUrl('/ws/signaling')

    const ws = new WebSocket(wsUrl)
    ws.binaryType = 'arraybuffer'
    wsRef.current = ws

    rtc.setSignalingSender((signal) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(signal))
      }
    })

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'JOIN_BY_PIN', payload: activePin }))
    }

    ws.onmessage = async (event) => {
      if (event.data instanceof ArrayBuffer) {
        rtc.handleBinaryPacket(event.data)
        return
      }
      try {
        const signal = JSON.parse(event.data)
        if (signal.type === 'WEBRTC_OFFER' && signal.payload) {
          await rtc.handleRemoteOffer(signal.payload)
        } else if (signal.type === 'WEBRTC_ICE_CANDIDATE' && signal.payload) {
          await rtc.handleRemoteIceCandidate(signal.payload)
        } else if (signal.type === 'BATCH_OFFER' && Array.isArray(signal.payload)) {
          handleIncomingBatchOfferRef.current(signal.payload as FileMetadata[])
        } else if (signal.type === 'FILE_OFFER' && signal.payload) {
          handleIncomingBatchOfferRef.current([signal.payload as FileMetadata])
        } else if (signal.type === 'SCREEN_SHARE_STOP') {
          rtc.handleRemoteScreenShareStop()
          setRemoteScreenStream(null)
        } else if (signal.type === 'TEXT_MESSAGE' && signal.payload) {
          setLivePeerMessage(String(signal.payload))
          soundEngine.chatMsg()
        }
      } catch (err) {
        console.warn('Signaling error:', err)
      }
    }

    ws.onerror = (err) => {
      console.warn('[Signaling] WebSocket error, maintaining fallback channel:', err)
    }

    ws.onclose = () => {
      console.debug('[Signaling] WebSocket closed')
    }

    return () => {
      try {
        ws.close()
      } catch {
        // Socket already closed
      }
      rtc.close()
    }
  }, [sessionId, activePin])

  // One-click ZIP generation and download
  const handleDownloadAllAsZip = async () => {
    if (receivedFiles.length === 0) return
    setIsZipping(true)
    setZipProgress(0)
    try {
      const zipEntries = receivedFiles.map((item) => ({
        name: item.metadata.fileName,
        relativePath: item.metadata.relativePath || item.metadata.fileName,
        blob: item.blob,
      }))
      const zipBlob = await ZipArchiver.createZip(zipEntries, (pct) => setZipProgress(pct))
      ZipArchiver.downloadBlob(zipBlob, `w2w-share-${activePin || 'bundle'}.zip`)
      soundEngine.transferComplete()
    } catch (err) {
      console.error('Failed to generate ZIP archive:', err)
      setErrorMsg(`Failed to bundle ZIP: ${err instanceof Error ? err.message : 'Unknown error'}`)
      soundEngine.errorTone()
    } finally {
      setIsZipping(false)
    }
  }

  const handleDownloadAndDecrypt = () => {
    if (sessionId && activePin && batchMetadata.length > 0) {
      void triggerDownloadAndDecrypt(sessionId, activePin, batchMetadata, burnAfterReading)
    }
  }


  const formatBytes = (bytes: number) => {
    if (bytes === 0) return '0 B'
    const k = 1024
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB']
    const i = Math.floor(Math.log(bytes) / Math.log(k))
    return `${(bytes / Math.pow(k, i)).toFixed(2)} ${sizes[i]}`
  }

  return (
    <div className="space-y-6">
      {/* 6-Digit PIN Entry Box (Split Cells Inspired by MangoShare) */}
      {!sessionId && (
        <div className="dashed-container p-4 sm:p-12 rounded-2xl bg-carbon text-center max-w-lg mx-auto relative cyber-grid">
          <div className="absolute inset-0 bg-stipple-grid opacity-20 pointer-events-none rounded-2xl" />

          <div className="relative z-10 flex flex-col items-center space-y-5">
            <div className="w-12 h-12 sm:w-14 sm:h-14 rounded-full bg-surface-alt border border-periwinkle/40 flex items-center justify-center text-periwinkle animate-pulse-neon">
              <ShieldCheckIcon className="w-6 h-6 sm:w-7 sm:h-7" weight="duotone" />
            </div>

            <div>
              <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#7089ba]/10 border border-[#7089ba]/20 text-[10px] font-mono text-[#7089ba] font-bold mb-2">
                <span>MANGO-P2P ZERO-KNOWLEDGE CLAIM</span>
              </div>
              <h4 className="text-lg sm:text-xl font-bold text-paper font-sans">
                Enter 6-Digit Room Code / PIN
              </h4>
              <p className="text-xs text-steel mt-1 max-w-sm">
                Instant peer claim. Decrypted directly inside your browser with hardware AES-256-GCM.
              </p>
              {selectedInterface && (
                <div className="mt-2.5 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-surface-alt border border-carbon text-[10px] font-mono text-steel max-w-full truncate">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0"></span>{' '}
                  <span className="truncate">Interface: <strong className="text-paper">{selectedInterface.name}</strong> ({selectedInterface.ip})</span>
                </div>
              )}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault()
                void handleLookup(pinInput)
              }}
              className="w-full space-y-4"
            >
              {/* Interactive 6-Cell Split PIN Box */}
              <div className="flex items-center justify-center gap-1 sm:gap-2.5 my-2">
                {PIN_SLOT_IDS.map((slotId, index) => (
                  <input
                    key={slotId}
                    ref={(el) => { inputRefs.current[index] = el }}
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={1}
                    value={pinDigits[index]}
                    onChange={(e) => handleDigitChange(index, e.target.value)}
                    onKeyDown={(e) => handleKeyDown(index, e)}
                    onPaste={handlePaste}
                    className="w-9 h-12 sm:w-13 sm:h-16 text-center text-xl sm:text-3xl font-mono font-extrabold bg-[#0d0d0d] border border-[#2c2c2c] focus:shadow-[0_0_15px_rgba(112,137,186,0.3)] focus:outline-none rounded-xl text-white transition-all caret-[#7089ba] cursor-text"
                  />
                ))}
              </div>

              {/* Paste helper and error notice */}
              <div className="flex items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={handlePasteFromClipboard}
                  className="px-3 py-1 rounded-lg bg-carbon border border-[#282828] hover:border-[#7089ba]/40 text-[11px] font-mono text-steel hover:text-white flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  {pastedNotice ? (
                    <>
                      <CheckIcon className="w-3.5 h-3.5 text-emerald-400" />
                      <span className="text-emerald-400">PIN Pasted!</span>
                    </>
                  ) : (
                    <>
                      <CopyIcon className="w-3.5 h-3.5 text-[#7089ba]" />
                      <span>Paste Code from Clipboard</span>
                    </>
                  )}
                </button>
              </div>

              {errorMsg && (
                <div className="flex items-center justify-center gap-1.5 text-xs text-[#eb5757]">
                  <WarningCircleIcon className="w-4 h-4" />
                  <span>{errorMsg}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={loading || pinInput.length !== 6}
                className="w-full py-3 rounded-full bg-white text-black font-semibold text-xs hover:bg-white/90 disabled:opacity-50 transition-all flex items-center justify-center gap-2 cursor-pointer shadow-sm"
              >
                {loading ? (
                  <>
                    <ArrowsClockwiseIcon className="w-4 h-4 animate-spin text-black" />
                    <span>Locating Transfer Vault...</span>
                  </>
                ) : (
                  <>
                    <DownloadSimpleIcon className="w-4 h-4" />
                    <span>Claim & Decrypt Files</span>
                  </>
                )}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Found Session Details & Staged Download */}
      {sessionId && (
        <div className="p-4 sm:p-8 rounded-2xl bg-[#141414] border border-carbon space-y-5 sm:space-y-6 cyber-grid">
          {/* Header */}
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 border-b border-carbon pb-4">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-[10px] uppercase tracking-wider text-emerald-400 bg-emerald-400/10 px-2.5 py-0.5 rounded-full border border-emerald-400/30 flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  PEER VAULT ACTIVE
                </span>
                {isDirectP2p && (
                  <span className="text-[10px] font-mono text-emerald-300 bg-emerald-500/20 px-2 py-0.5 rounded-full border border-emerald-500/30">
                    WEBRTC DIRECT P2P
                  </span>
                )}
                {burnAfterReading && (
                  <span className="flex items-center gap-1 text-[10px] font-mono text-[#eb5757] bg-[#eb5757]/10 px-2 py-0.5 rounded-full border border-[#eb5757]/20">
                    <FlameIcon className="w-3 h-3" />
                    BURN AFTER READING
                  </span>
                )}
              </div>
              <div className="text-xl font-bold text-white mt-1 font-sans">
                PIN / CODE: <span className="font-mono text-[#7089ba] tracking-widest">{activePin}</span>
              </div>
            </div>

            <button
              onClick={() => {
                receivedFiles.forEach((item) => {
                  try {
                    URL.revokeObjectURL(item.blobUrl)
                  } catch {
                    // Ignored
                  }
                })
                cryptoEngine.clearKeyCache()
                setSessionId(null)
                setActivePin(null)
                setReceivedFiles([])
                setBatchMetadata([])
                setRemoteScreenStream(null)
                setLivePeerMessage(null)
                setLiveAlert(null)
                setPinDigits(['', '', '', '', '', ''])
                setPinInput('')
              }}
              className="px-3.5 py-1.5 rounded-full bg-carbon border border-[#282828] text-xs font-mono text-steel hover:text-white hover:border-[#7089ba]/50 transition-colors cursor-pointer"
            >
              Disconnect
            </button>
          </div>

          {/* Live Alert Banner */}
          {liveAlert && (
            <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-between gap-3 text-xs font-mono text-emerald-400 shadow-sm animate-pulse">
              <div className="flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
                <span className="font-bold">{liveAlert}</span>
              </div>
              <span className="text-[10px] bg-emerald-400/20 px-2 py-0.5 rounded border border-emerald-400/30 uppercase font-bold">
                AUTO-DOWNLOADING
              </span>
            </div>
          )}

          {/* Live Screen Viewer Stream */}
          {remoteScreenStream && (
            <LiveScreenViewer
              stream={remoteScreenStream}
              onClose={() => {
                rtcManagerRef.current?.handleRemoteScreenShareStop()
                setRemoteScreenStream(null)
              }}
            />
          )}

          {/* Live Peer Note Box */}
          {livePeerMessage && (
            <div className="p-3.5 rounded-xl bg-carbon/60 border border-[#7089ba]/40 flex items-center justify-between gap-3 text-xs font-mono">
              <div className="flex items-center gap-2.5 min-w-0">
                <ChatCircleTextIcon className="w-4 h-4 text-[#7089ba] shrink-0" />
                <div className="min-w-0">
                  <div className="text-[10px] text-steel font-bold uppercase tracking-wider">
                    LIVE NOTE FROM SENDER
                  </div>
                  <div className="text-white break-words mt-0.5">{livePeerMessage}</div>
                </div>
              </div>
              <button
                type="button"
                onClick={async () => {
                  try {
                    await navigator.clipboard?.writeText(livePeerMessage)
                    setLiveCopied(true)
                    setTimeout(() => setLiveCopied(false), 2000)
                  } catch {
                    // Clipboard access fallback
                  }
                }}
                className="px-2.5 py-1 rounded-lg bg-[#161616] hover:bg-[#222] border border-[#333] text-[11px] text-steel hover:text-white transition-colors cursor-pointer shrink-0 flex items-center gap-1"
              >
                {liveCopied ? (
                  <>
                    <CheckIcon className="w-3.5 h-3.5 text-emerald-400" />
                    <span className="text-emerald-400">Copied</span>
                  </>
                ) : (
                  <>
                    <CopyIcon className="w-3.5 h-3.5 text-[#7089ba]" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            </div>
          )}

          {/* Staged File List with Categories */}
          <div className="space-y-2">
            <div className="text-xs font-mono text-steel">
              PAYLOAD MANIFEST ({batchMetadata.length} {batchMetadata.length === 1 ? 'FILE' : 'FILES'})
            </div>

            <div className="max-h-60 overflow-y-auto space-y-2 pr-1">
              {batchMetadata.map((meta, idx) => {
                const category = detectFileTypeCategory(meta.fileName, meta.mimeType || '')
                return (
                  <div
                    key={`${meta.fileName}-${idx}`}
                    className="flex items-center justify-between p-3 rounded-xl bg-carbon border border-[#242424] text-xs"
                  >
                    <div className="flex items-center gap-3 min-w-0 pr-2">
                      <div className="w-8 h-8 rounded-lg bg-[#141414] border border-[#282828] flex items-center justify-center shrink-0">
                        {category === 'image' && <ImageIcon className="w-4 h-4 text-cyan-400" />}
                        {category === 'video' && <VideoCameraIcon className="w-4 h-4 text-purple-400" />}
                        {category === 'audio' && <MusicNotesIcon className="w-4 h-4 text-pink-400" />}
                        {category === 'archive' && <ArchiveIcon className="w-4 h-4 text-amber-400" />}
                        {category === 'code' && <CodeIcon className="w-4 h-4 text-emerald-400" />}
                        {category === 'document' && <FileIcon className="w-4 h-4 text-blue-400" />}
                        {category === 'other' && <FileIcon className="w-4 h-4 text-[#7089ba]" />}
                      </div>
                      <div className="min-w-0">
                        <div className="truncate text-white font-mono font-medium">
                          {meta.fileName}
                        </div>
                        <div className="text-[10px] text-steel font-mono">
                          <span className="text-[#7089ba] uppercase">[{category}]</span>{' · '}{formatBytes(meta.fileSize)}{' · '}{meta.totalChunks} chunks{meta.isCompressed ? ' · Gzip' : ''}
                        </div>
                      </div>
                    </div>

                    <span className="font-mono text-[10px] text-[#7089ba] bg-[#7089ba]/10 px-2 py-0.5 rounded border border-[#7089ba]/20 shrink-0">
                      AES-256
                    </span>
                  </div>
                )
              })}
            </div>
          </div>

          {/* Progress / Status Display with ETA */}
          {downloading && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs font-mono">
                <span className="text-steel truncate max-w-xs">{statusText}</span>
                <div className="flex items-center gap-2 font-bold">
                  {downloadEtaSeconds !== null && downloadEtaSeconds > 0 && (
                    <span className="text-[#7089ba] font-mono text-[11px]">
                      ETA: ~{formatEta(downloadEtaSeconds)}
                    </span>
                  )}
                  <span className="text-white">{downloadPercent}%</span>
                </div>
              </div>
              <div className="w-full h-2.5 bg-carbon rounded-full overflow-hidden border border-[#242424]">
                <div
                  className="h-full bg-linear-to-r from-[#7089ba] to-[#9bb2e5] transition-all duration-300"
                  style={{ width: `${downloadPercent}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-[11px] font-mono text-steel pt-0.5">
                <span>Chunk {currentChunkIndex} / {totalChunksCount}</span>
                {downloading && downloadSpeedMbps > 0 && (
                  <span className="text-emerald-400 font-semibold">{downloadSpeedMbps.toFixed(2)} MB/s</span>
                )}
              </div>
            </div>
          )}

          {/* Live Real-Time Telemetry & Throughput Chart */}
          {(downloading || receivedFiles.length > 0) && (
            <TransferTelemetryChart
              currentSpeedMbps={downloadSpeedMbps}
              totalBytes={batchMetadata.reduce((acc, m) => acc + (m.fileSize || 0), 0)}
              transferredBytes={transferredBytes}
              isDirectP2p={isDirectP2p}
              isCompressed={batchMetadata.some((m) => !!m.isCompressed)}
              originalSizeBytes={batchMetadata.reduce((acc, m) => acc + (m.originalSize || m.fileSize || 0), 0)}
              currentChunk={currentChunkIndex}
              totalChunks={totalChunksCount}
              isComplete={!downloading && receivedFiles.length > 0}
            />
          )}

          {/* Burned Notice */}
          {burnedNotice && (
            <div className="p-3 rounded-xl bg-[#eb5757]/10 border border-[#eb5757]/20 flex items-center gap-2 text-xs text-[#eb5757]">
              <FlameIcon className="w-4 h-4 shrink-0" />
              <span>Burn-After-Reading executed: Server payload has auto-destructed.</span>
            </div>
          )}

          {/* Decrypted Ready Files */}
          {receivedFiles.length > 0 && (
            <div className="space-y-3 pt-2">
              <div className="flex items-center justify-between">
                <div className="text-xs font-mono text-[#7089ba] flex items-center gap-1.5">
                  <CheckCircleIcon className="w-4 h-4" weight="bold" />
                  <span>Decrypted & Verified Files ({receivedFiles.length}):</span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {onSwitchToSend && (
                    <button
                      type="button"
                      onClick={onSwitchToSend}
                      className="px-3.5 py-1.5 rounded-full bg-carbon border border-[#282828] text-white text-xs font-mono hover:border-[#7089ba]/60 flex items-center gap-1.5 transition-all cursor-pointer"
                    >
                      <ArrowsClockwiseIcon className="w-3.5 h-3.5 text-[#7089ba]" />
                      <span>Send Files</span>
                    </button>
                  )}

                  {/* Download All as .ZIP Button */}
                  {receivedFiles.length > 1 && (
                    <button
                      type="button"
                      onClick={handleDownloadAllAsZip}
                      disabled={isZipping}
                      className="px-3.5 py-1.5 rounded-full bg-white text-black font-semibold text-xs hover:bg-white/90 disabled:opacity-50 flex items-center gap-1.5 transition-all cursor-pointer shadow-md"
                    >
                      {isZipping ? (
                        <>
                          <ArrowsClockwiseIcon className="w-3.5 h-3.5 animate-spin text-black" />
                          <span>Packing ZIP ({zipProgress}%)...</span>
                        </>
                      ) : (
                        <>
                          <ArchiveIcon className="w-3.5 h-3.5 text-black" weight="fill" />
                          <span>Download All as .ZIP</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
              </div>

              <div className="space-y-2">
                {receivedFiles.map((item) => (
                  <div
                    key={`${item.metadata.fileName}-${item.metadata.sha256 || item.blobUrl}`}
                    className="flex items-center justify-between p-3 rounded-xl bg-void border border-[#282828] text-xs"
                  >
                    <div className="flex items-center gap-2 min-w-0 pr-2">
                      <FileIcon className="w-4 h-4 text-white shrink-0" />
                      <div className="min-w-0">
                        <div className="truncate text-white font-mono">{item.metadata.fileName}</div>
                        {item.metadata.relativePath && item.metadata.relativePath !== item.metadata.fileName && (
                          <div className="text-[10px] text-steel font-mono truncate">
                            {item.metadata.relativePath}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        onClick={() =>
                          setPreviewItem({
                            fileName: item.metadata.fileName,
                            mimeType: item.metadata.mimeType,
                            blobUrl: item.blobUrl,
                            size: item.metadata.fileSize,
                          })
                        }
                        className="px-2.5 py-1 rounded-full border border-[#282828] text-white text-[11px] hover:border-white flex items-center gap-1 transition-colors cursor-pointer"
                      >
                        <EyeIcon className="w-3.5 h-3.5 text-[#7089ba]" />
                        <span>Preview</span>
                      </button>

                      <a
                        href={item.blobUrl}
                        download={item.metadata.fileName}
                        className="px-3 py-1 rounded-full bg-white text-black text-[11px] font-semibold hover:bg-white/90 flex items-center gap-1 transition-all cursor-pointer shadow-sm"
                      >
                        <DownloadSimpleIcon className="w-3.5 h-3.5" />
                        <span>Download</span>
                      </a>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Action Trigger */}
          {receivedFiles.length === 0 && (
            <button
              onClick={handleDownloadAndDecrypt}
              disabled={downloading}
              className="w-full py-3 rounded-full bg-white text-black font-semibold text-sm hover:bg-white/90 disabled:opacity-50 transition-all flex items-center justify-center gap-2 cursor-pointer shadow-sm"
            >
              {downloading ? (
                <>
                  <ArrowsClockwiseIcon className="w-4 h-4 animate-spin text-black" />
                  <span>Streaming Chunks & Decrypting...</span>
                </>
              ) : (
                <>
                  <DownloadSimpleIcon className="w-4 h-4" />
                  <span>Start Decryption & Download</span>
                </>
              )}
            </button>
          )}
        </div>
      )}

      {/* Media Preview Modal */}
      <MediaPreviewModal
        item={previewItem}
        onClose={() => setPreviewItem(null)}
      />
    </div>
  )
}
