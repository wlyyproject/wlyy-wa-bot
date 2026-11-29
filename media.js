'use strict'

const fs = require('fs')
const { execFile } = require('child_process')
const { injectWebpExif } = require('./exif')

const WEBP_LADDER = [
  [512, 60, 15], [384, 60, 15], [320, 60, 15],
  [384, 45, 12], [320, 45, 12], [256, 45, 10],
  [320, 30, 10], [256, 30, 8], [256, 20, 8],
]

function runProcess(bin, args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${bin} failed: ${(stderr || err.message || '').trim()}`))
      resolve(stdout)
    })
  })
}

async function probeMedia(filePath, ffprobeBin = 'ffprobe') {
  const out = await runProcess(ffprobeBin, [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,codec_name,width,height,duration',
    '-show_entries', 'format=duration',
    '-of', 'json',
    filePath,
  ])
  const parsed = JSON.parse(out)
  const streams = parsed.streams || []
  return {
    hasAudio: streams.some((s) => s.codec_type === 'audio'),
    duration: parseFloat(parsed.format?.duration || '0'),
    streams,
  }
}

async function videoToAnimatedWebp(inputPath, outputPath, options) {
  const { maxSeconds, maxBytes, exifPayload, ffmpegBin = 'ffmpeg' } = options
  const trimArgs = maxSeconds > 0 ? ['-t', String(maxSeconds)] : []

  for (const [size, quality, fps] of WEBP_LADDER) {
    await runProcess(ffmpegBin, [
      '-y', '-v', 'error', '-i', inputPath, ...trimArgs,
      '-vf', `fps=${fps},scale=${size}:${size}:force_original_aspect_ratio=increase,crop=${size}:${size}`,
      '-loop', '0', '-c:v', 'libwebp_anim', '-lossless', '0',
      '-q:v', String(quality), '-preset', 'default', '-an', outputPath,
    ])
    const raw = fs.readFileSync(outputPath)
    const buffer = exifPayload
      ? injectWebpExif(raw, exifPayload, { width: size, height: size })
      : raw
    console.log(`[media] webp ${buffer.length} bytes (${size}x${size}, q=${quality}, fps=${fps})`)
    if (buffer.length <= maxBytes) return { buffer, size, quality, fps }
  }
  throw new Error(`Converted WebP exceeds ${maxBytes} bytes`)
}

async function videoToStickerOpus(inputPath, outputPath, options) {
  const { maxSeconds, ffmpegBin = 'ffmpeg' } = options
  const intermediate = `${outputPath}.step1.ogg`
  const trimArgs = maxSeconds > 0 ? ['-t', String(maxSeconds)] : []
  try {
    await runProcess(ffmpegBin, [
      '-y', '-v', 'error', '-i', inputPath, '-vn', ...trimArgs,
      '-c:a', 'libopus', '-b:a', '64k', intermediate,
    ])
    await runProcess(ffmpegBin, [
      '-y', '-v', 'error', '-i', intermediate, '-ac', '1',
      '-c:a', 'libopus', '-b:a', '32k', outputPath,
    ])
    return fs.readFileSync(outputPath)
  } finally {
    try { fs.unlinkSync(intermediate) } catch (_) {}
  }
}

module.exports = { WEBP_LADDER, probeMedia, videoToAnimatedWebp, videoToStickerOpus }
