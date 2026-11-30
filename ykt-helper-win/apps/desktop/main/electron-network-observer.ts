import type { WebContents } from 'electron';
import {
  isClassroomReportResponse,
  isProblemSubmissionResponse,
  type BrowserLessonCollector,
  type NetworkRecorder,
} from '@ykt/routing';

interface RequestMetadata {
  method: string;
  url: string;
  resourceType: string;
  requestHeaders: Readonly<Record<string, string>>;
  startedAt: number;
}

interface CdpRequestMetadata {
  method: string;
  url: string;
  body: string | null;
  stream?: ResponseBodyStream;
}

interface CdpResponseMetadata {
  url: string;
  status: number;
  mimeType: string;
  resourceType: string;
  headers: Readonly<Record<string, string>>;
  stream?: ResponseBodyStream;
}

interface ResponseBodyStream {
  buffered: Promise<Buffer | null>;
  chunks: Buffer[];
  byteLength: number;
  receivedBytes: number;
  overflowed: boolean;
}

interface CdpMessage {
  requestId?: string;
  type?: string;
  encodedDataLength?: number;
  dataLength?: number;
  data?: string;
  request?: { method?: string; url?: string; postData?: string };
  response?: {
    url?: string;
    status?: number;
    mimeType?: string;
    headers?: Readonly<Record<string, unknown>>;
    opcode?: number;
    payloadData?: string;
  };
  url?: string;
  errorMessage?: string;
}

const LAB_BODY_LIMIT = 64 * 1024;
// Keep a bounded cache for responses that complete before streaming can start.
const COLLECTOR_BODY_LIMIT = 32 * 1024 * 1024;
const NETWORK_BUFFER_LIMIT = 64 * 1024 * 1024;
const STREAMED_BODY_LIMIT = 64 * 1024 * 1024;

export class ElectronNetworkObserver {
  readonly #requests = new Map<number, RequestMetadata>();
  readonly #cdpRequests = new Map<string, CdpRequestMetadata>();
  readonly #cdpResponses = new Map<string, CdpResponseMetadata>();
  readonly #webSockets = new Map<string, string>();
  #deepCapture = false;
  #deepCaptureError: string | null = null;
  #manualDetach = false;

  constructor(
    private readonly contents: WebContents,
    private readonly recorder: NetworkRecorder,
    private readonly onDeepStateChanged: () => void,
    private readonly lessonCollector?: BrowserLessonCollector,
    private readonly captureSessionRequests = true,
  ) {}

  get deepCapture(): boolean {
    return this.#deepCapture;
  }

  get deepCaptureError(): string | null {
    return this.#deepCaptureError;
  }

  async start(): Promise<void> {
    if (this.contents.isDestroyed()) return;
    if (this.captureSessionRequests) {
      const webRequest = this.contents.session.webRequest;
      const filter = { urls: ['<all_urls>'] };

      webRequest.onBeforeSendHeaders(filter, (details, callback) => {
        this.#requests.set(details.id, {
          method: details.method,
          url: details.url,
          resourceType: details.resourceType,
          requestHeaders: flattenHeaders(details.requestHeaders),
          startedAt: Date.now(),
        });
        callback({});
      });

      webRequest.onCompleted(filter, (details) => {
        const request = this.#requests.get(details.id);
        this.#requests.delete(details.id);
        this.recorder.addHttp({
          source: 'browser',
          phase: 'complete',
          requestId: String(details.id),
          method: request?.method ?? details.method,
          url: request?.url ?? details.url,
          resourceType: request?.resourceType ?? details.resourceType,
          statusCode: details.statusCode,
          durationMs: request
            ? Math.max(0, Date.now() - request.startedAt)
            : null,
          requestHeaders: request?.requestHeaders ?? {},
          responseHeaders: flattenHeaders(details.responseHeaders),
          body: null,
          error: null,
        });
      });

      webRequest.onErrorOccurred(filter, (details) => {
        const request = this.#requests.get(details.id);
        this.#requests.delete(details.id);
        this.recorder.addHttp({
          source: 'browser',
          phase: 'complete',
          requestId: String(details.id),
          method: request?.method ?? details.method,
          url: request?.url ?? details.url,
          resourceType: request?.resourceType ?? details.resourceType,
          statusCode: null,
          durationMs: request
            ? Math.max(0, Date.now() - request.startedAt)
            : null,
          requestHeaders: request?.requestHeaders ?? {},
          responseHeaders: {},
          body: null,
          error: details.error,
        });
      });
    }

    this.contents.debugger.on('message', (_event, method, params) => {
      void this.handleDebuggerMessage(method, params as CdpMessage);
    });
    this.contents.debugger.on('detach', (_event, reason) => {
      this.#cdpRequests.clear();
      this.#cdpResponses.clear();
      this.#webSockets.clear();
      this.#deepCapture = false;
      if (!this.#manualDetach) {
        this.#deepCaptureError = `深度捕获已断开：${reason}`;
      }
      this.#manualDetach = false;
      this.onDeepStateChanged();
    });
    await this.ensureDebuggerAttached();
  }

  async setDeepCapture(enabled: boolean): Promise<void> {
    if (this.contents.isDestroyed()) return;
    if (enabled === this.#deepCapture) return;

    if (!enabled) {
      this.#deepCapture = false;
      this.onDeepStateChanged();
      return;
    }

    if (await this.ensureDebuggerAttached()) {
      this.#deepCapture = true;
    }
    this.onDeepStateChanged();
  }

  destroy(): void {
    if (this.captureSessionRequests && !this.contents.isDestroyed()) {
      const webRequest = this.contents.session.webRequest;
      webRequest.onBeforeSendHeaders(null);
      webRequest.onCompleted(null);
      webRequest.onErrorOccurred(null);
    }
    if (this.contents.isDestroyed()) return;
    if (this.contents.debugger.isAttached()) {
      this.#manualDetach = true;
      this.contents.debugger.detach();
    }
  }

  private async handleDebuggerMessage(
    method: string,
    params: CdpMessage,
  ): Promise<void> {
    const requestId = params.requestId;
    if (!requestId) return;

    if (method === 'Network.requestWillBeSent') {
      const url = params.request?.url ?? '';
      const request: CdpRequestMetadata = {
        method: params.request?.method ?? 'GET',
        url,
        body: params.request?.postData ?? null,
      };
      if (this.lessonCollector && isLessonDataResponseUrl(url)) {
        request.stream = this.startResponseStream(requestId);
      }
      this.#cdpRequests.set(requestId, request);
      return;
    }

    if (method === 'Network.responseReceived') {
      const response = params.response;
      if (!response) return;
      const request = this.#cdpRequests.get(requestId);
      const metadata: CdpResponseMetadata = {
        url: response.url ?? request?.url ?? '',
        status: response.status ?? 0,
        mimeType: response.mimeType ?? '',
        resourceType: params.type ?? 'Other',
        headers: flattenUnknownHeaders(response.headers),
      };
      this.#cdpResponses.set(requestId, metadata);
      if (
        this.lessonCollector &&
        metadata.status >= 200 &&
        metadata.status < 300
      ) {
        const isReport = isClassroomReportUrl(metadata.url);
        if (isTextResponse(metadata) && isLessonDataResponseUrl(metadata.url)) {
          metadata.stream =
            request?.stream ?? this.startResponseStream(requestId);
        }
        if (metadata.resourceType === 'Image' || isReport) {
          await this.lessonCollector.observeHttp({
            url: metadata.url,
            statusCode: metadata.status,
            body: '',
            contextId: String(this.contents.id),
            resourceType: metadata.resourceType,
          });
        }
      }
      return;
    }

    if (method === 'Network.dataReceived') {
      const stream = this.#cdpResponses.get(requestId)?.stream;
      if (stream) stream.receivedBytes += params.dataLength ?? 0;
      if (stream && params.data && !stream.overflowed) {
        stream.byteLength += Buffer.byteLength(params.data, 'base64');
        if (stream.byteLength > STREAMED_BODY_LIMIT) {
          stream.overflowed = true;
          stream.chunks.length = 0;
        } else {
          stream.chunks.push(Buffer.from(params.data, 'base64'));
        }
      }
      return;
    }

    if (
      method === 'Network.loadingFinished' ||
      method === 'Network.loadingFailed'
    ) {
      const request = this.#cdpRequests.get(requestId);
      const response = this.#cdpResponses.get(requestId);
      this.#cdpRequests.delete(requestId);
      this.#cdpResponses.delete(requestId);
      if (method === 'Network.loadingFinished' && response) {
        await this.captureResponseBody(
          requestId,
          request,
          response,
          params.encodedDataLength ?? 0,
        );
      }
      return;
    }

    if (method === 'Network.webSocketCreated') {
      const url = params.url ?? '';
      this.#webSockets.set(requestId, url);
      if (this.#deepCapture) {
        this.recorder.addWebSocket({
          source: 'browser',
          requestId,
          url,
          direction: 'opened',
          opcode: null,
          payload: null,
          error: null,
        });
      }
      return;
    }

    if (
      method === 'Network.webSocketFrameSent' ||
      method === 'Network.webSocketFrameReceived'
    ) {
      const direction =
        method === 'Network.webSocketFrameSent' ? 'sent' : 'received';
      const payload = params.response?.payloadData ?? null;
      await this.lessonCollector?.observeWebSocket({
        requestId,
        direction,
        payload,
      });
      if (this.#deepCapture) {
        this.recorder.addWebSocket({
          source: 'browser',
          requestId,
          url: this.#webSockets.get(requestId) ?? '',
          direction,
          opcode: params.response?.opcode ?? null,
          payload,
          error: null,
        });
      }
      return;
    }

    if (method === 'Network.webSocketFrameError') {
      this.recorder.addWebSocket({
        source: 'browser',
        requestId,
        url: this.#webSockets.get(requestId) ?? '',
        direction: 'error',
        opcode: null,
        payload: null,
        error: params.errorMessage ?? 'WebSocket frame error',
      });
      return;
    }

    if (method === 'Network.webSocketClosed') {
      await this.lessonCollector?.observeWebSocket({
        requestId,
        direction: 'closed',
        payload: null,
      });
      if (this.#deepCapture) {
        this.recorder.addWebSocket({
          source: 'browser',
          requestId,
          url: this.#webSockets.get(requestId) ?? '',
          direction: 'closed',
          opcode: null,
          payload: null,
          error: null,
        });
      }
      this.#webSockets.delete(requestId);
    }
  }

  private startResponseStream(requestId: string): ResponseBodyStream {
    const buffered = this.contents.debugger
      .sendCommand('Network.streamResourceContent', { requestId })
      .then((result: { bufferedData?: string }) =>
        typeof result.bufferedData === 'string'
          ? Buffer.from(result.bufferedData, 'base64')
          : null,
      )
      .catch(() => null);
    return {
      buffered,
      chunks: [],
      byteLength: 0,
      receivedBytes: 0,
      overflowed: false,
    };
  }

  private async readResponseBody(
    requestId: string,
    stream: ResponseBodyStream | undefined,
    encodedDataLength: number,
  ): Promise<string | undefined> {
    if (stream) {
      // The command returns bytes received before streaming, even when some
      // dataReceived events arrive before its reply.
      const buffered = await stream.buffered;
      if (stream.overflowed) return;
      if (buffered) {
        const byteLength = buffered.length + stream.byteLength;
        if (byteLength > STREAMED_BODY_LIMIT) return;
        if (byteLength > 0 && byteLength === stream.receivedBytes) {
          return Buffer.concat(
            [buffered, ...stream.chunks],
            byteLength,
          ).toString('utf8');
        }
      }
    }
    if (encodedDataLength > COLLECTOR_BODY_LIMIT) return;
    const result = (await this.contents.debugger.sendCommand(
      'Network.getResponseBody',
      { requestId },
    )) as { body?: string; base64Encoded?: boolean };
    return result.base64Encoded ? undefined : result.body;
  }

  private async captureResponseBody(
    requestId: string,
    request: CdpRequestMetadata | undefined,
    response: CdpResponseMetadata,
    encodedDataLength: number,
  ): Promise<void> {
    if (!isTextResponse(response)) return;
    const neededByLessonCollector =
      this.lessonCollector !== undefined &&
      (isLessonDataResponseUrl(response.url) ||
        isProblemSubmissionResponseUrl(response.url));
    if (!this.#deepCapture && !neededByLessonCollector) return;

    try {
      const body = await this.readResponseBody(
        requestId,
        response.stream,
        encodedDataLength,
      );
      if (!body) return;

      await this.lessonCollector?.observeHttp({
        url: response.url,
        statusCode: response.status,
        body,
        ...(request
          ? { method: request.method, requestBody: request.body }
          : {}),
        contextId: String(this.contents.id),
        resourceType: response.resourceType,
      });
      if (
        this.#deepCapture &&
        Buffer.byteLength(body, 'utf8') <= LAB_BODY_LIMIT
      ) {
        this.recorder.addHttp({
          source: 'browser',
          phase: 'body',
          requestId,
          method: request?.method ?? 'GET',
          url: response.url,
          resourceType: response.resourceType,
          statusCode: response.status,
          durationMs: null,
          requestHeaders: {},
          responseHeaders: response.headers,
          body,
          error: null,
        });
      }
    } catch {
      // Bodies can disappear from the CDP cache before they are requested.
    }
  }

  private async ensureDebuggerAttached(): Promise<boolean> {
    if (this.contents.isDestroyed()) return false;
    if (this.contents.debugger.isAttached()) return true;
    try {
      this.contents.debugger.attach('1.3');
      await this.contents.debugger.sendCommand('Network.enable', {
        maxTotalBufferSize: NETWORK_BUFFER_LIMIT,
        maxResourceBufferSize: COLLECTOR_BODY_LIMIT,
        maxPostDataSize: LAB_BODY_LIMIT,
      });
      this.#deepCaptureError = null;
      return true;
    } catch (error: unknown) {
      if (this.contents.debugger.isAttached()) {
        this.#manualDetach = true;
        this.contents.debugger.detach();
      }
      this.#deepCapture = false;
      this.#deepCaptureError =
        error instanceof Error ? error.message : '无法监听浏览器课堂数据';
      return false;
    }
  }
}

function isLessonDataResponseUrl(value: string): boolean {
  const pathname = URL.parse(value)?.pathname ?? '';
  return (
    (pathname.includes('presentation') && pathname.includes('fetch')) ||
    isClassroomReportResponse(pathname)
  );
}

function isClassroomReportUrl(value: string): boolean {
  try {
    return isClassroomReportResponse(new URL(value).pathname);
  } catch {
    return false;
  }
}

function isProblemSubmissionResponseUrl(value: string): boolean {
  try {
    return isProblemSubmissionResponse(new URL(value).pathname);
  } catch {
    return false;
  }
}

function isTextResponse(response: CdpResponseMetadata): boolean {
  return (
    ['XHR', 'Fetch'].includes(response.resourceType) &&
    /json|text|javascript|xml/i.test(response.mimeType)
  );
}

function flattenHeaders(
  headers: Readonly<Record<string, string[] | string>> | undefined,
): Readonly<Record<string, string>> {
  if (!headers) return {};
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.join('\n') : value,
    ]),
  );
}

function flattenUnknownHeaders(
  headers: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string>> {
  if (!headers) return {};
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key, String(value)]),
  );
}
