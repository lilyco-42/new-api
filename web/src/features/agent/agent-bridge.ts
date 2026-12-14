import type {
  ChatCompletionToolCall,
  LocalToolProvider,
} from '@/features/playground/types'
/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/
import { api } from '@/lib/api'
import { getFreshAuthHeaders } from '@/lib/auth-session'

import { getAgentAccountContext } from './agent-account-scope'
import { localAgentToolProvider } from './agent-tool-provider'
import { formatMcpApprovalArguments } from './mcp-tool-provider'

const REQUEST_TIMEOUT_MS = 45_000
const HANDSHAKE_TIMEOUT_MS = 10_000
const INITIAL_RECONNECT_DELAY_MS = 1_000
const MAX_RECONNECT_DELAY_MS = 30_000
export const AGENT_BRIDGE_PROTOCOL_VERSION = 1 as const
const AGENT_BRIDGE_CAPABILITIES = [
  'github.read',
  'developer.cli.status',
  'workspace.read',
  'code.search',
  'vcs.history',
  'mcp.list',
  'mcp.call',
] as const

export type AgentBridgeStatus =
  | 'unavailable'
  | 'connecting'
  | 'connected'
  | 'offline'
  | 'error'

type BridgeEnvelope = {
  type: string
  protocol_version?: number
  capabilities?: string[]
  request_id?: string
  device_id?: number
  desktop_connected?: boolean
  credential?: string
  access_token?: string
  operation?: string
  params?: unknown
  result?: unknown
  error?: string
}

type AgentDevice = {
  id: number
  device_name: string
  created_at?: string
  revoked_at?: string | null
}

export type AgentRunEvent = {
  event_id: number
  device_id: number
  request_id: string
  type: string
  operation: string
  input_digest?: string
  output_digest?: string
  error_code?: string
  created_at: string
}

export type AgentPairingSession = {
  id: number
  pairing_ticket: string
  expires_at: string
}

type BridgeListener = (status: AgentBridgeStatus) => void
type EnvelopeListener = (envelope: BridgeEnvelope) => void

function bridgeUrl(role: 'browser' | 'desktop'): string {
  if (typeof window === 'undefined') return ''
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${window.location.host}/api/agent/bridge/${role}`
}

function requestId(): string {
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`
  return `agent-${random}`
}

function isBridgeEnvelope(value: unknown): value is BridgeEnvelope {
  return Boolean(
    value &&
    typeof value === 'object' &&
    typeof (value as BridgeEnvelope).type === 'string'
  )
}

function getTauriInvoke():
  | ((command: string, args?: Record<string, unknown>) => Promise<unknown>)
  | null {
  if (typeof window === 'undefined') return null
  const tauri = (
    window as Window & {
      __TAURI__?: {
        core?: {
          invoke?: (
            command: string,
            args?: Record<string, unknown>
          ) => Promise<unknown>
        }
      }
    }
  ).__TAURI__
  return tauri?.core?.invoke ?? null
}

function responseData<T>(value: unknown): T {
  if (!value || typeof value !== 'object') {
    throw new Error('The agent bridge returned an invalid response.')
  }
  const response = value as { success?: boolean; data?: T; message?: string }
  if (response.success === false) {
    throw new Error(response.message || 'The agent bridge request failed.')
  }
  return response.data as T
}

/** A single authenticated browser or desktop WebSocket session. */
export class AgentBridgeClient {
  private socket: WebSocket | null = null
  private connecting: Promise<void> | null = null
  private cancelConnecting: ((error: Error) => void) | null = null
  private heartbeat: number | null = null
  private handshakeTimeout: number | null = null
  private reconnectTimer: number | null = null
  private reconnectAttempts = 0
  private active = false
  private generation = 0
  private readonly pending = new Map<
    string,
    {
      resolve: (value: unknown) => void
      reject: (error: Error) => void
      timer: number
    }
  >()
  private status: AgentBridgeStatus
  private readonly listeners = new Set<BridgeListener>()
  private readonly envelopeListeners = new Set<EnvelopeListener>()

  constructor(
    private readonly role: 'browser' | 'desktop',
    private readonly deviceId: number,
    private readonly credential?: string
  ) {
    this.status = typeof WebSocket === 'undefined' ? 'unavailable' : 'offline'
  }

  getStatus(): AgentBridgeStatus {
    return this.status
  }

  onStatus(listener: BridgeListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onEnvelope(listener: EnvelopeListener): () => void {
    this.envelopeListeners.add(listener)
    return () => this.envelopeListeners.delete(listener)
  }

  private setStatus(status: AgentBridgeStatus): void {
    this.status = status
    for (const listener of this.listeners) listener(status)
  }

  async connect(): Promise<void> {
    if (this.socket?.readyState === WebSocket.OPEN) return
    if (this.connecting) return this.connecting
    const url = bridgeUrl(this.role)
    if (!url || this.deviceId <= 0) {
      this.setStatus('unavailable')
      throw new Error('The agent bridge is unavailable in this environment.')
    }
    this.active = true
    const generation = this.generation

    let browserAccessToken: string | undefined
    if (this.role === 'browser') {
      const headers = await getFreshAuthHeaders()
      if (!this.active || generation !== this.generation) return
      browserAccessToken = headers.Authorization?.replace(/^Bearer\s+/i, '')
      if (!browserAccessToken) {
        this.setStatus('error')
        throw new Error('Sign in before connecting the agent bridge.')
      }
    }

    this.setStatus('connecting')
    let cancelConnecting = (_error: Error) => {}
    const connection = new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(url)
      this.socket = socket
      let settled = false
      const isCurrentSocket = () =>
        this.active && generation === this.generation && this.socket === socket
      const fail = (error: Error) => {
        if (!settled) {
          settled = true
          if (this.active && generation === this.generation) {
            this.setStatus('error')
          }
          reject(error)
        }
      }
      cancelConnecting = fail
      this.cancelConnecting = fail
      socket.onopen = () => {
        if (!isCurrentSocket()) return
        this.handshakeTimeout = window.setTimeout(() => {
          this.handshakeTimeout = null
          fail(new Error('The agent bridge handshake timed out.'))
          if (isCurrentSocket()) socket.close()
        }, HANDSHAKE_TIMEOUT_MS)
        socket.send(
          JSON.stringify({
            type: 'hello',
            protocol_version: AGENT_BRIDGE_PROTOCOL_VERSION,
            capabilities: AGENT_BRIDGE_CAPABILITIES,
            device_id: this.deviceId,
            ...(this.role === 'desktop' ? { credential: this.credential } : {}),
            ...(this.role === 'browser'
              ? { access_token: browserAccessToken }
              : {}),
          })
        )
      }
      socket.onmessage = (event) => {
        if (!isCurrentSocket()) return
        let envelope: unknown
        try {
          envelope = JSON.parse(String(event.data))
        } catch {
          fail(new Error('The agent bridge returned invalid JSON.'))
          return
        }
        if (!isBridgeEnvelope(envelope)) {
          fail(new Error('The agent bridge returned an invalid message.'))
          return
        }
        for (const listener of this.envelopeListeners) listener(envelope)
        if (envelope.type === 'hello_ack') {
          if (
            envelope.protocol_version !== undefined &&
            envelope.protocol_version !== AGENT_BRIDGE_PROTOCOL_VERSION
          ) {
            fail(
              new Error(
                `The agent bridge protocol is incompatible (server v${envelope.protocol_version}, client v${AGENT_BRIDGE_PROTOCOL_VERSION}).`
              )
            )
            socket.close()
            return
          }
          if (!settled) {
            settled = true
            if (this.handshakeTimeout !== null) {
              window.clearTimeout(this.handshakeTimeout)
              this.handshakeTimeout = null
            }
            this.reconnectAttempts = 0
            this.setStatus(
              this.role === 'browser' && envelope.desktop_connected === false
                ? 'offline'
                : 'connected'
            )
            this.heartbeat = window.setInterval(() => {
              if (socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ type: 'ping' }))
              }
            }, 30_000)
            resolve()
          }
          return
        }
        if (envelope.type === 'pong') {
          if (
            this.role === 'browser' &&
            typeof envelope.desktop_connected === 'boolean'
          ) {
            this.setStatus(envelope.desktop_connected ? 'connected' : 'offline')
          }
          return
        }
        if (
          (envelope.type === 'tool_result' || envelope.type === 'tool_error') &&
          envelope.request_id
        ) {
          const pending = this.pending.get(envelope.request_id)
          if (!pending) return
          window.clearTimeout(pending.timer)
          this.pending.delete(envelope.request_id)
          if (envelope.type === 'tool_error') {
            if (
              this.role === 'browser' &&
              envelope.error?.toLowerCase().includes('agent device is offline')
            ) {
              this.setStatus('offline')
            }
            pending.reject(
              new Error(envelope.error || 'The desktop tool failed.')
            )
          } else {
            pending.resolve(envelope.result)
          }
        }
      }
      socket.onerror = () => {
        fail(new Error('The agent bridge connection failed.'))
        if (isCurrentSocket()) socket.close()
      }
      socket.onclose = () => {
        if (!isCurrentSocket()) return
        this.socket = null
        if (this.handshakeTimeout !== null) {
          window.clearTimeout(this.handshakeTimeout)
          this.handshakeTimeout = null
        }
        if (this.heartbeat !== null) {
          window.clearInterval(this.heartbeat)
          this.heartbeat = null
        }
        this.setStatus('offline')
        const error = new Error('The paired desktop is offline.')
        for (const pending of this.pending.values()) {
          window.clearTimeout(pending.timer)
          pending.reject(error)
        }
        this.pending.clear()
        fail(error)
        this.scheduleReconnect(generation)
      }
    })
    const connecting = connection.finally(() => {
      if (this.connecting === connecting) this.connecting = null
      if (this.cancelConnecting === cancelConnecting) {
        this.cancelConnecting = null
      }
    })
    this.connecting = connecting
    return connecting
  }

  private scheduleReconnect(generation: number): void {
    if (
      !this.active ||
      generation !== this.generation ||
      this.reconnectTimer !== null
    ) {
      return
    }
    const exponent = Math.min(this.reconnectAttempts, 5)
    const delay = Math.min(
      MAX_RECONNECT_DELAY_MS,
      INITIAL_RECONNECT_DELAY_MS * 2 ** exponent
    )
    this.reconnectAttempts += 1
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null
      if (!this.active || generation !== this.generation) return
      void this.connect().catch(() => {
        // A closed socket schedules the next attempt from its close handler.
      })
    }, delay)
  }

  async request(
    operation: string,
    params: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<unknown> {
    if (signal.aborted) {
      throw new DOMException('The tool was cancelled.', 'AbortError')
    }
    await this.connect()
    if (this.role === 'browser' && this.status !== 'connected') {
      throw new Error('The paired desktop or Radxa device is offline.')
    }
    const socket = this.socket
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error('The paired desktop is offline.')
    }
    const id = requestId()
    return new Promise<unknown>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('The paired desktop tool timed out.'))
      }, REQUEST_TIMEOUT_MS)
      const abort = () => {
        window.clearTimeout(timer)
        this.pending.delete(id)
        reject(new DOMException('The tool was cancelled.', 'AbortError'))
      }
      signal.addEventListener('abort', abort, { once: true })
      this.pending.set(id, {
        resolve: (value) => {
          signal.removeEventListener('abort', abort)
          resolve(value)
        },
        reject: (error) => {
          signal.removeEventListener('abort', abort)
          reject(error)
        },
        timer,
      })
      socket.send(
        JSON.stringify({
          type: 'tool_request',
          request_id: id,
          device_id: this.deviceId,
          operation,
          params,
        })
      )
    })
  }

  async send(envelope: BridgeEnvelope): Promise<void> {
    const socket = this.socket
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error('The paired desktop is offline.')
    }
    socket.send(JSON.stringify(envelope))
  }

  close(): void {
    this.active = false
    this.generation += 1
    this.cancelConnecting?.(new Error('The agent bridge was closed.'))
    this.cancelConnecting = null
    this.connecting = null
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.handshakeTimeout !== null) {
      window.clearTimeout(this.handshakeTimeout)
      this.handshakeTimeout = null
    }
    const socket = this.socket
    this.socket = null
    socket?.close()
    if (this.heartbeat !== null) {
      window.clearInterval(this.heartbeat)
      this.heartbeat = null
    }
    const error = new Error('The agent bridge was closed.')
    for (const pending of this.pending.values()) {
      window.clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    this.setStatus('offline')
  }
}

export const BRIDGE_TOOLS = localAgentToolProvider.tools

export function createBrowserAgentBridge(
  deviceId: number
): AgentBridgeClient | null {
  if (getTauriInvoke()) return null
  return new AgentBridgeClient('browser', deviceId)
}

export async function listAgentDevices(): Promise<AgentDevice[]> {
  const response = await api.get('/api/agent/devices', {
    skipErrorHandler: true,
    skipAuthRefresh: true,
  })
  return responseData<AgentDevice[]>(response.data).filter(
    (device) => device && device.id > 0 && !device.revoked_at
  )
}

export async function listAgentRunEvents(
  deviceId: number,
  afterEventId = 0,
  limit = 100
): Promise<AgentRunEvent[]> {
  if (!Number.isInteger(deviceId) || deviceId <= 0) return []
  const response = await api.get('/api/agent/events', {
    params: {
      device_id: deviceId,
      after_event_id: Math.max(0, Math.trunc(afterEventId)),
      limit: Math.min(100, Math.max(1, Math.trunc(limit))),
    },
    skipErrorHandler: true,
  })
  return responseData<AgentRunEvent[]>(response.data).filter(
    (event) =>
      event &&
      Number.isInteger(event.event_id) &&
      event.event_id > 0 &&
      typeof event.request_id === 'string' &&
      typeof event.type === 'string'
  )
}

export async function createAgentPairing(
  replaceDeviceId?: number
): Promise<AgentPairingSession> {
  if (
    replaceDeviceId !== undefined &&
    (!Number.isInteger(replaceDeviceId) || replaceDeviceId <= 0)
  ) {
    throw new Error('The device to re-pair is invalid.')
  }
  const response = await api.post(
    '/api/agent/pairings',
    replaceDeviceId ? { replace_device_id: replaceDeviceId } : {},
    {
      skipErrorHandler: true,
    }
  )
  return responseData<AgentPairingSession>(response.data)
}

export async function confirmAgentPairing(
  pairingId: number,
  confirmationTicket: string
): Promise<void> {
  if (!Number.isInteger(pairingId) || pairingId <= 0) {
    throw new Error('The pairing id is invalid.')
  }
  const ticket = confirmationTicket.trim()
  if (ticket.length < 16 || ticket.length > 256) {
    throw new Error('The confirmation ticket is invalid.')
  }
  await api.post(
    `/api/agent/pairings/${pairingId}/confirm`,
    { confirmation_ticket: ticket },
    { skipErrorHandler: true }
  )
}

export function createBrowserBridgeProvider(
  client: AgentBridgeClient
): LocalToolProvider {
  return {
    tools: BRIDGE_TOOLS,
    availableTools: () =>
      client.getStatus() === 'connected' ? BRIDGE_TOOLS : [],
    // The paired CLI is an optional per-user capability. Never advertise it
    // unless its device is currently connected; browser and server tools stay
    // usable through the web provider while it is offline.
    isAvailable: () => client.getStatus() === 'connected',
    invoke: async (call: ChatCompletionToolCall, signal: AbortSignal) => {
      if (
        !BRIDGE_TOOLS.some((tool) => tool.function.name === call.function.name)
      ) {
        throw new Error(`Tool is not allowed: ${call.function.name}.`)
      }
      let params: unknown
      try {
        params = JSON.parse(call.function.arguments)
      } catch {
        throw new Error('GitHub issue arguments must be valid JSON.')
      }
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        throw new Error('Tool arguments must be a JSON object.')
      }
      if (call.function.name === 'files.preview') {
        const filePath = (params as Record<string, unknown>).path
        if (
          typeof window === 'undefined' ||
          typeof window.confirm !== 'function' ||
          !window.confirm(
            `Read ${String(filePath ?? '')} and send its contents to the selected AI model? Credential and key files are blocked.`
          )
        ) {
          throw new Error('File preview was not approved.')
        }
      }
      const result = await client.request(
        call.function.name,
        params as Record<string, unknown>,
        signal
      )
      return JSON.stringify({
        source: 'paired desktop gh cli',
        operation: call.function.name,
        data: result,
      })
    },
  }
}

/**
 * Handles tool requests received by a desktop peer. The actual execution is
 * still performed by the existing typed Tauri provider; this module only
 * transports the request and result over the authenticated WebSocket.
 */
export async function startDesktopAgentBridge(
  userId: number,
  onStatus?: BridgeListener
): Promise<(() => void) | null> {
  const invoke = getTauriInvoke()
  if (!invoke) return null
  if (!Number.isSafeInteger(userId) || userId <= 0) return null
  const accountContext = await getAgentAccountContext()
  if (accountContext.userId !== userId) return null
  const credential = await invoke('agent_device_credential_get', {
    user_id: userId,
    access_token: accountContext.accessToken,
  })
  if (typeof credential !== 'string' || credential.trim() === '') return null
  const deviceIdValue = await invoke('agent_device_id_get', {
    user_id: userId,
    access_token: accountContext.accessToken,
  })
  const deviceId = typeof deviceIdValue === 'number' ? deviceIdValue : 0
  if (deviceId <= 0) return null
  const currentAccount = await getAgentAccountContext()
  if (currentAccount.userId !== userId) return null

  const client = new AgentBridgeClient('desktop', deviceId, credential)
  const removeListener = onStatus ? client.onStatus(onStatus) : () => {}
  const removeEnvelope = client.onEnvelope(async (envelope) => {
    if (envelope.type !== 'tool_request') return
    const operation = envelope.operation
    const isCliTool = localAgentToolProvider.tools.some(
      (tool) => tool.function.name === operation
    )
    if (
      !operation ||
      (!isCliTool && operation !== 'mcp.list' && operation !== 'mcp.call') ||
      !envelope.request_id
    ) {
      await client.send({
        type: 'tool_error',
        request_id: envelope.request_id,
        error: 'Tool is not allowed on this desktop.',
      })
      return
    }
    try {
      let structured: unknown
      if (operation === 'mcp.list') {
        const currentAccount = await getAgentAccountContext()
        if (currentAccount.userId !== userId) {
          throw new Error('The signed-in account changed. Retry the request.')
        }
        structured = await invoke('mcp_list', {
          user_id: userId,
          access_token: currentAccount.accessToken,
        })
      } else if (operation === 'mcp.call') {
        const params = envelope.params ?? {}
        const display = formatMcpApprovalArguments(params)
        if (
          typeof window === 'undefined' ||
          typeof window.confirm !== 'function' ||
          !window.confirm(
            `Allow paired browser MCP call with these exact parameters?\n\n${display}`
          )
        ) {
          throw new Error('MCP call was not approved on the paired desktop.')
        }
        const currentAccount = await getAgentAccountContext()
        if (currentAccount.userId !== userId) {
          throw new Error('The signed-in account changed. Retry the request.')
        }
        structured = await invoke('mcp_call', {
          request: {
            ...params,
            user_id: userId,
            access_token: currentAccount.accessToken,
          },
        })
      } else {
        const call: ChatCompletionToolCall = {
          id: envelope.request_id,
          type: 'function',
          function: {
            name: operation,
            arguments: JSON.stringify(envelope.params ?? {}),
          },
        }
        const result = await localAgentToolProvider.invoke(
          call,
          new AbortController().signal
        )
        try {
          structured = JSON.parse(result)
        } catch {
          // A bounded string is still returned as an opaque tool result.
          structured = result
        }
      }
      await client.send({
        type: 'tool_result',
        request_id: envelope.request_id,
        device_id: deviceId,
        result: structured,
      })
    } catch (error) {
      await client.send({
        type: 'tool_error',
        request_id: envelope.request_id,
        error: error instanceof Error ? error.message : 'Desktop tool failed.',
      })
    }
  })
  void client.connect().catch(() => {
    // The client retries transient connection failures while this bridge is active.
  })
  return () => {
    removeListener()
    removeEnvelope()
    client.close()
  }
}

export async function pairCurrentDesktop(
  userId: number
): Promise<{ deviceId: number }> {
  const invoke = getTauriInvoke()
  if (!invoke) {
    throw new Error('Pairing is available in the Lain42 desktop app.')
  }
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error('Sign in before pairing this desktop.')
  }
  const initialAccount = await getAgentAccountContext()
  if (initialAccount.userId !== userId) {
    throw new Error('The signed-in account changed. Start pairing again.')
  }
  const publicKey = `tauri-${requestId()}`
  const currentDesktopDevices = (await listAgentDevices()).filter(
    (device) => device.device_name === 'Lain42 desktop'
  )
  const replaceDeviceId =
    currentDesktopDevices.length === 1 ? currentDesktopDevices[0].id : undefined
  const created = await createAgentPairing(replaceDeviceId)
  const claimed = responseData<{
    id: number
    confirmation_ticket: string
    redeem_ticket: string
  }>(
    (
      await api.post(
        '/api/agent/pairings/claim',
        {
          pairing_ticket: created.pairing_ticket,
          device_name: 'Lain42 desktop',
          device_public_key: publicKey,
        },
        { skipErrorHandler: true }
      )
    ).data
  )
  await api.post(
    `/api/agent/pairings/${claimed.id}/confirm`,
    { confirmation_ticket: claimed.confirmation_ticket },
    { skipErrorHandler: true }
  )
  const redeemed = responseData<{ device: AgentDevice; credential: string }>(
    (
      await api.post(
        '/api/agent/pairings/redeem',
        { pairing_id: claimed.id, redeem_ticket: claimed.redeem_ticket },
        { skipErrorHandler: true }
      )
    ).data
  )
  const currentAccount = await getAgentAccountContext()
  if (currentAccount.userId !== userId) {
    throw new Error('The signed-in account changed. Start pairing again.')
  }
  await invoke('agent_device_credential_set', {
    credential: redeemed.credential,
    deviceId: redeemed.device.id,
    userId,
    accessToken: currentAccount.accessToken,
  })
  return { deviceId: redeemed.device.id }
}
