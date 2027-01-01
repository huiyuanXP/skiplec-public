import net from 'node:net'

// Self-contained bridge mounted into a Linux sandbox. It only forwards bytes between its stdio
// and the daemon's tool server, after presenting the per-run token on the connection's first line.

function parseArgs(argv: string[]): { socketPath: string; port: number; token: string } {
  let socketPath = ''
  let port = 0
  let token = ''
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--socket') socketPath = argv[++i] ?? ''
    else if (argv[i] === '--port') port = Number(argv[++i] ?? '0')
    else if (argv[i] === '--token') token = argv[++i] ?? ''
  }
  return { socketPath, port, token }
}

const { socketPath, port, token } = parseArgs(process.argv.slice(2))
const hasPort = Number.isInteger(port) && port > 0
if (!token || (socketPath ? hasPort : !hasPort)) {
  process.stderr.write('sandbox tools requires --token and either --socket or --port\n')
  process.exit(2)
}

const socket = socketPath ? net.connect(socketPath) : net.connect(port, '127.0.0.1')

let hadError = false
let finished = false

function fail(message: string): void {
  if (hadError) return
  hadError = true
  const singleLine = message.replace(/[\r\n]+/g, ' ').trim()
  process.stderr.write(`sandbox tools: ${singleLine}\n`)
}

function finish(): void {
  if (finished) return
  finished = true
  process.exitCode = hadError ? 1 : 0
  process.stdin.destroy()
  process.stdout.end()
}

socket.once('connect', () => {
  socket.write(`${token}\n`)
  process.stdin.on('data', (chunk: Buffer) => {
    if (socket.destroyed) return
    if (!socket.write(chunk)) process.stdin.pause()
  })
  socket.on('drain', () => {
    if (!socket.destroyed && !process.stdin.destroyed) process.stdin.resume()
  })
  process.stdin.on('end', () => {
    if (!socket.destroyed) socket.end()
  })
  process.stdin.on('error', (error: Error) => {
    fail(error.message)
    socket.destroy()
  })
})

socket.on('data', (chunk: Buffer) => {
  if (!process.stdout.write(chunk)) {
    socket.pause()
    process.stdout.once('drain', () => socket.resume())
  }
})

socket.on('error', (error: Error) => {
  fail(error.message)
})

socket.on('end', () => {
  finish()
})

socket.on('close', () => {
  finish()
})
