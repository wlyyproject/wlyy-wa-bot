
'use strict'

const config = require('./config')
const {
  StickerQueue,
  extractCommandMedia,
} = require('./sticker')

const phoneNumber = (process.env.WHATSAPP_PHONE || '').replace(/\D/g, '')
const authDir = config.authDir || 'auth'

let reconnecting = false

async function startBot() {
  const baileys = await import('@whiskeysockets/baileys')

  const makeWASocket = baileys.default
  const {
    useMultiFileAuthState,
    DisconnectReason,
  } = baileys

  const { state, saveCreds } = await useMultiFileAuthState(authDir)

  const sock = makeWASocket({
    auth: state,
    logger: require('pino')({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['wlyy WA Bot', 'Chrome', '1.0.0'],
  })

  const stickerQueue = new StickerQueue()
  let pairingRequested = false
  let socketClosed = false
  let pairingTimer = null

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update

    if (
      connection === 'connecting' &&
      !state.creds.registered &&
      phoneNumber &&
      !pairingRequested &&
      !pairingTimer
    ) {
      console.log('Menunggu koneksi WhatsApp siap sebelum meminta kode pairing...')

      pairingTimer = setTimeout(async () => {
        pairingTimer = null

        if (socketClosed || state.creds.registered || pairingRequested) return

        pairingRequested = true

        try {
          const code = await sock.requestPairingCode(phoneNumber)

          console.log('')
          console.log('==============================')
          console.log('KODE PAIRING WHATSAPP:')
          console.log(code)
          console.log('==============================')
          console.log('Masukkan kode di WhatsApp.')
          console.log('')
        } catch (error) {
          pairingRequested = false
          console.error(
            'Gagal meminta kode pairing:',
            error?.message || error
          )
        }
      }, 5000)
    }

    if (connection === 'open') {
      socketClosed = false
      reconnecting = false
      console.log('WhatsApp bot berhasil terhubung!')
    }

    if (connection === 'close') {
      socketClosed = true

      if (pairingTimer) {
        clearTimeout(pairingTimer)
        pairingTimer = null
      }

      const statusCode = lastDisconnect?.error?.output?.statusCode

      if (statusCode === DisconnectReason.loggedOut) {
        console.log('Sesi WhatsApp logout. Perlu pairing ulang.')
        return
      }

      if (!reconnecting) {
        reconnecting = true
        console.log('Koneksi terputus. Mencoba menghubungkan ulang...')

        setTimeout(() => {
          reconnecting = false
          startBot().catch(console.error)
        }, 3000)
      }
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return

    for (const message of messages) {
      try {
        if (!message.message || !message.key.remoteJid) continue
        if (message.key.fromMe) continue

        const jid = message.key.remoteJid
        const content = message.message

        const text = (
          content.conversation ||
          content.extendedTextMessage?.text ||
          content.imageMessage?.caption ||
          content.videoMessage?.caption ||
          ''
        ).trim()

        const command = text.toLowerCase()

        if (command === '!ping') {
          await sock.sendMessage(
            jid,
            { text: 'pong' },
            { quoted: message }
          )
          continue
        }

        if (command === '!sticker') {
          const media = extractCommandMedia(content, '!sticker')

          if (!media) {
            await sock.sendMessage(
              jid,
              {
                text:
                  'Cara membuat stiker:\n\n' +
                  '• Kirim foto dengan caption !sticker\n' +
                  '• Kirim video dengan caption !sticker\n' +
                  '• Balas foto atau video dengan !sticker',
              },
              { quoted: message }
            )
            continue
          }

          await sock.sendMessage(
            jid,
            { text: 'Sedang membuat stiker...' },
            { quoted: message }
          )

          stickerQueue.enqueue(sock, message, media)
        }
      } catch (error) {
        console.error('[bot] Kesalahan pesan:', error.message)
      }
    }
  })
}

startBot().catch((error) => {
  console.error('[bot] Gagal menjalankan bot:', error)
  process.exit(1)
})
