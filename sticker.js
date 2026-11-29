'use strict'

const fs = require('fs')
const path = require('path')
const { execFile } = require('child_process')
const pino = require('pino')

const config = require('./config')
const {
  buildStickerExif,
  injectWebpExif,
} = require('./exif')

const {
  probeMedia,
  videoToAnimatedWebp,
  videoToStickerOpus,
} = require('./media')

const silentLogger = pino({ level: 'silent' })

function unwrapMessage(message) {
  let current = message

  while (current) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message
    } else {
      break
    }
  }

  return current
}

function getMessageText(msg) {
  return (
    msg?.imageMessage?.caption ||
    msg?.videoMessage?.caption ||
    msg?.extendedTextMessage?.text ||
    msg?.conversation ||
    ''
  ).trim()
}

function extractCommandMedia(rawMessage, command) {
  const msg = unwrapMessage(rawMessage)
  if (!msg) return null

  if (getMessageText(msg).toLowerCase() !== command.toLowerCase()) {
    return null
  }

  if (msg.imageMessage) {
    return { type: 'image', message: msg.imageMessage }
  }

  if (msg.videoMessage) {
    return { type: 'video', message: msg.videoMessage }
  }

  const quoted = unwrapMessage(
    msg.extendedTextMessage?.contextInfo?.quotedMessage
  )

  if (quoted?.imageMessage) {
    return { type: 'image', message: quoted.imageMessage }
  }

  if (quoted?.videoMessage) {
    return { type: 'video', message: quoted.videoMessage }
  }

  return null
}

function extractCommandVideo(rawMessage, command) {
  const media = extractCommandMedia(rawMessage, command)
  return media?.type === 'video' ? media.message : null
}

async function downloadBuffer(message, type) {
  const { downloadContentFromMessage } =
    await import('@whiskeysockets/baileys')

  const stream = await downloadContentFromMessage(message, type)
  const chunks = []

  for await (const chunk of stream) {
    chunks.push(chunk)
  }

  return Buffer.concat(chunks)
}

function runProcess(bin, args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        return reject(
          new Error((stderr || err.message || 'Process failed').trim())
        )
      }

      resolve(stdout)
    })
  })
}

async function react(sock, message, emoji) {
  try {
    await sock.sendMessage(message.key.remoteJid, {
      react: { text: emoji, key: message.key },
    })
  } catch (_) {}
}

class StickerQueue {
  constructor() {
    this.queue = []
    this.busy = false

    this.tmpDir = config.tempDir || 'tmp'
    this.maxBytes = config.maxDownloadBytes || 20 * 1024 * 1024

    this.exifPayload = buildStickerExif({
      pack: config.stickerPackName,
      author: config.stickerAuthor,
      packId: config.stickerPackId,
    })

    fs.mkdirSync(this.tmpDir, { recursive: true })
  }

  enqueue(sock, message, media) {
    this.queue.push({ sock, message, media })
    this.pump()
  }

  async pump() {
    if (this.busy) return

    const job = this.queue.shift()
    if (!job) return

    this.busy = true

    try {
      await this.processJob(job)
    } finally {
      this.busy = false
      this.pump()
    }
  }

  async makeImageSticker(inputPath, outputPath) {
    await runProcess('ffmpeg', [
      '-y',
      '-v', 'error',
      '-i', inputPath,
      '-frames:v', '1',
      '-vf',
      'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
      '-c:v', 'libwebp',
      '-lossless', '0',
      '-q:v', '80',
      outputPath,
    ])

    const raw = fs.readFileSync(outputPath)

    return injectWebpExif(
      raw,
      this.exifPayload,
      { width: 512, height: 512 }
    )
  }

  async processJob({ sock, message, media }) {
    const {
      prepareWAMessageMedia,
      generateWAMessageFromContent,
    } = await import('@whiskeysockets/baileys')

    const jid = message.key.remoteJid
    const id = (message.key.id || `job-${Date.now()}`)
      .replace(/[^a-zA-Z0-9_-]/g, '_')

    const inputPath = path.join(this.tmpDir, `${id}.input`)
    const webpPath = path.join(this.tmpDir, `${id}.webp`)
    const oggPath = path.join(this.tmpDir, `${id}.ogg`)

    await react(sock, message, '⏳')

    try {
      const input = await downloadBuffer(
        media.message,
        media.type === 'image' ? 'image' : 'video'
      )

      if (!input.length) throw new Error('Media kosong')

      if (input.length > this.maxBytes) {
        throw new Error('Ukuran media terlalu besar')
      }

      fs.writeFileSync(inputPath, input)

      if (media.type === 'image') {
        const sticker = await this.makeImageSticker(
          inputPath,
          webpPath
        )

        await sock.sendMessage(jid, { sticker })
        await react(sock, message, '✅')
        return
      }

      const info = await probeMedia(inputPath)

      const result = await videoToAnimatedWebp(
        inputPath,
        webpPath,
        {
          maxSeconds: config.maxVideoSeconds,
          maxBytes: config.maxWebpBytes,
          exifPayload: this.exifPayload,
        }
      )

      let audioBuffer = null

      if (info.hasAudio) {
        audioBuffer = await videoToStickerOpus(
          inputPath,
          oggPath,
          { maxSeconds: config.maxAudioSeconds }
        )
      }

      const uploadOptions = {
        upload: sock.waUploadToServer,
        logger: silentLogger,
      }

      const { stickerMessage } = await prepareWAMessageMedia(
        { sticker: result.buffer },
        uploadOptions
      )

      stickerMessage.isAnimated = true
      stickerMessage.width = result.size
      stickerMessage.height = result.size

      if (audioBuffer) {
        const { audioMessage } = await prepareWAMessageMedia(
          { audio: audioBuffer },
          uploadOptions
        )

        stickerMessage.audioMessage = audioMessage

        const waMessage = generateWAMessageFromContent(
          jid,
          {
            audioStickerMessage: {
              message: { stickerMessage },
            },
          },
          { userJid: sock.user.id }
        )

        await sock.relayMessage(
          jid,
          waMessage.message,
          { messageId: waMessage.key.id }
        )
      } else {
        await sock.sendMessage(jid, { sticker: result.buffer })
      }

      await react(sock, message, '✅')
    } catch (error) {
      console.error('[sticker] Error:', error.message)

      await react(sock, message, '❌')

      try {
        await sock.sendMessage(
          jid,
          { text: `Gagal membuat stiker: ${error.message}` },
          { quoted: message }
        )
      } catch (_) {}
    } finally {
      for (const file of [inputPath, webpPath, oggPath]) {
        try {
          fs.unlinkSync(file)
        } catch (_) {}
      }
    }
  }
}

module.exports = {
  StickerQueue,
  extractCommandMedia,
  extractCommandVideo,
  unwrapMessage,
    }
        
