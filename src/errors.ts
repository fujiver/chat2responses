/**
 * Shared error hierarchy for all gateway layers.
 *
 * HTTP responses always use the OpenAI/Responses error envelope:
 *   {"error": {"message": "...", "type": "...", "param": null, "code": "..."}}
 *
 * Streaming failures that happen after the downstream SSE response has started
 * are converted by the stream translator into a `response.failed` event.
 */

export interface GatewayErrorOptions {
  statusCode?: number;
  code?: string;
  errorType?: string;
  param?: string | null;
}

export interface ErrorEnvelope {
  error: {
    message: string;
    type: string;
    param: string | null;
    code: string;
  };
}

export class GatewayError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly errorType: string;
  readonly param: string | null;

  constructor(message: string, options: GatewayErrorOptions = {}) {
    super(message);
    this.name = new.target.name;
    this.statusCode = options.statusCode ?? 400;
    this.code = options.code ?? "invalid_request";
    this.errorType = options.errorType ?? "invalid_request_error";
    this.param = options.param ?? null;
  }

  toBody(): ErrorEnvelope {
    return {
      error: {
        message: this.message,
        type: this.errorType,
        param: this.param,
        code: this.code,
      },
    };
  }
}

export class AuthenticationError extends GatewayError {
  constructor(message = "Invalid or missing API key.") {
    super(message, {
      statusCode: 401,
      code: "invalid_api_key",
      errorType: "authentication_error",
    });
  }
}

export class ModelNotFoundError extends GatewayError {
  readonly model: string;

  constructor(model: string) {
    super(`The model '${model}' is not configured on this gateway.`, {
      statusCode: 404,
      code: "model_not_found",
      errorType: "invalid_request_error",
      param: "model",
    });
    this.model = model;
  }
}

export class NoChannelAvailableError extends GatewayError {
  readonly model: string;

  constructor(model: string) {
    super(`No enabled upstream channel is available for model '${model}'.`, {
      statusCode: 503,
      code: "no_channel_available",
      errorType: "server_error",
    });
    this.model = model;
  }
}

export interface UpstreamErrorOptions extends GatewayErrorOptions {
  channelId?: string | null;
  upstreamStatus?: number | null;
  retryable?: boolean;
}

export class UpstreamError extends GatewayError {
  readonly channelId: string | null;
  readonly upstreamStatus: number | null;
  readonly retryable: boolean;

  constructor(message: string, options: UpstreamErrorOptions = {}) {
    super(message, {
      statusCode: options.statusCode ?? 502,
      code: options.code ?? "upstream_error",
      errorType: options.errorType ?? "server_error",
      param: options.param ?? null,
    });
    this.channelId = options.channelId ?? null;
    this.upstreamStatus = options.upstreamStatus ?? null;
    this.retryable = options.retryable ?? false;
  }
}
