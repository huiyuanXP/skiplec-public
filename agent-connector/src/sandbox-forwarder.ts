import { spawn } from 'node:child_process'
import net from 'node:net'

// Self-contained forwarder mounted into a Linux sandbox with no network namespace external route.
// It listens on the sandbox loopback and relays bytes to the daemon's bind-mounted unix proxy socket.

function parseArgs(argv: string[]): { socketPath: string; port: number; token: string; command: string | undefined; args: string[] } {
  let socketPath = ''
  let port = 0
  let token = ''
  let separator = argv.indexOf('--')
  if (separator < 0) separator = argv.length
  for (let i = 0; i < separator; i += 1) {
    if (argv[i] === '--socket') socketPath = argv[++i] ?? ''
    else if (argv[i] === '--port') port = Number(argv[++i] ?? '0')
    else if (argv[i] === '--token') token = argv[++i] ?? ''
  }
  return { socketPath, port, token, command: argv[separator + 1], args: argv.slice(separator + 2) }
}

const { socketPath, port, token, command, args } = parseArgs(process.argv.slice(2))
if (!socketPath || !token || !command) {
  process.stderr.write('sandbox forwarder requires --socket, --token and a command\n')
  process.exit(2)
}

// The harness inherits our stdio. Node's default pipe() checks process.stdout and
// process.stderr, opening them in nonblocking mode on the shared file descriptors.
// Keep backpressure local to the two sockets so synchronous RPC writes can block.
function relay(source: net.Socket, destination: net.Socket): void {
  source.on('data', (chunk: Buffer) => {
    if (!destination.write(chunk)) source.pause()
  })
  destination.on('drain', () => source.resume())
  source.once('end', () => destination.end())
}

const server = net.createServer((client) => {
  const upstream = net.connect(socketPath)
  relay(client, upstream)
  relay(upstream, client)
  const closeBoth = () => {
    client.destroy()
    upstream.destroy()
  }
  client.on('error', closeBoth)
  upstream.on('error', closeBoth)
  client.on('close', () => upstream.destroy())
  upstream.on('close', () => client.destroy())
})

server.on('error', (error) => {
  process.stderr.write(`sandbox forwarder failed: ${error.message}\n`)
  process.exit(1)
})

const startHarness = () => {
  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  const proxyUrl = `http://skiplec:${token}@127.0.0.1:${actualPort}`
  const childEnv = {
    ...process.env,
    HTTPS_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    HTTP_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    ALL_PROXY: proxyUrl,
    all_proxy: proxyUrl,
    NODE_USE_ENV_PROXY: '1',
  }
  const child = spawn(command, args, { stdio: 'inherit', env: childEnv })
  const forward = (signal: NodeJS.Signals) => {
    if (child.pid) child.kill(signal)
  }
  const onSigterm = () => forward('SIGTERM')
  const onSigint = () => forward('SIGINT')
  process.on('SIGTERM', onSigterm)
  process.on('SIGINT', onSigint)
  child.on('error', () => {
    server.close()
    process.exit(1)
  })
  child.on('exit', (code, signal) => {
    process.off('SIGTERM', onSigterm)
    process.off('SIGINT', onSigint)
    server.close()
    if (signal) process.kill(process.pid, signal)
    else process.exit(code ?? 1)
  })
}

// A daemon killed while bwrap is still starting leaves this process without a parent-death signal.
// Its proxy socket is dead by then, so the harness starts only after the socket answers.
const daemonCheck = net.connect(socketPath)
daemonCheck.once('error', (error) => {
  process.stderr.write(`sandbox forwarder could not reach the daemon: ${error.message}\n`)
  process.exit(1)
})
daemonCheck.once('connect', () => {
  daemonCheck.destroy()
  server.listen(port, '127.0.0.1', startHarness)
})
