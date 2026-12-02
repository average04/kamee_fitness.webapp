import { z } from "zod";
import { isUuid } from "@/lib/coaching/uuid";
import type { GatewayConfig } from "./config";
import { gatewaySessionId, HOSTED_GATEWAY_MODE } from "./contracts";

const uuid = z.string().length(36).refine(isUuid).transform((value) => value.toLowerCase());
const buyerInput = z.object({ expectedBuyerId: uuid }).strict();
const checkoutInput = buyerInput.extend({
  listingId: uuid,
  requestId: uuid,
  expectedVersionId: uuid,
  expectedPriceRevisionId: uuid,
});
const reconcileInput = buyerInput.extend({ checkoutSessionId: gatewaySessionId.optional() });
const offerOutput = z.object({
  buyerId: uuid,
  listingId: uuid,
  versionId: uuid,
  priceRevisionId: uuid,
  title: z.string().trim().min(1).max(240),
  amountMinor: z.string().regex(/^[1-9]\d{0,9}$/).refine((amount) => Number(amount) <= 2_147_483_647),
  currency: z.literal("PHP"),
});

export type GatewayCheckoutInput = z.infer<typeof checkoutInput>;

type Mutation = "checkout" | "reconcile";

type GatewayHttpDependencies = {
  getConfig: () => GatewayConfig | null;
  getActor: () => Promise<string | null>;
  checkRateLimit?: (actorId: string, action: Mutation) => Promise<boolean> | boolean;
  service: {
    getOffer?: (buyerId: string) => Promise<unknown | null>;
    createCheckout: (input: GatewayCheckoutInput) => Promise<unknown>;
    getOrder: (buyerId: string, orderId: string) => Promise<unknown | null>;
    getContent: (buyerId: string, orderId: string) => Promise<unknown | null>;
    reconcile: (buyerId: string, orderId: string, checkoutSessionId?: string) => Promise<unknown | null>;
    webhook: (raw: string, signature: string) => Promise<unknown>;
  };
};

const POST_BODY_LIMIT = 16 * 1024;
const WEBHOOK_BODY_LIMIT = 256 * 1024;
const publicErrors = {
  400: "Invalid request.",
  401: "Authentication required.",
  403: "Forbidden.",
  404: "Not found.",
  405: "Method not allowed.",
  409: "Conflict.",
  413: "Request too large.",
  415: "Unsupported media type.",
  429: "Too many requests.",
  503: "Coaching gateway unavailable.",
} as const;

class InvalidBody extends Error {
  constructor(readonly status: 400 | 413) {
    super(publicErrors[status]);
  }
}

function json(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return Response.json(body, { status, headers: { ...headers, "Cache-Control": "no-store" } });
}

function failure(status: keyof typeof publicErrors, headers?: Record<string, string>): Response {
  return json({ error: publicErrors[status] }, status, headers);
}

function serviceFailure(error: unknown): Response {
  if (error instanceof InvalidBody) return failure(error.status);
  if (!error || typeof error !== "object" || !("status" in error) ||
      !("code" in error) || typeof error.code !== "string") return failure(503);
  switch (error.status) {
    case 400:
    case 401:
    case 403:
    case 404:
    case 409:
    case 429:
      return failure(error.status);
    default:
      return failure(503);
  }
}

async function readBody(request: Request, limit: number): Promise<string> {
  if (Number(request.headers.get("Content-Length")) > limit) throw new InvalidBody(413);
  const reader = request.body?.getReader();
  if (!reader) throw new InvalidBody(400);

  // Fatal UTF-8 decoding and BOM preservation keep the signed text byte-for-byte reversible.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let bytesRead = 0;
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      bytesRead += value.byteLength;
      if (bytesRead > limit) throw new InvalidBody(413);
      body += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error instanceof InvalidBody ? error : new InvalidBody(400);
  } finally {
    reader.releaseLock();
  }
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new InvalidBody(400);
  }
}

export function createGatewayHttp({
  getConfig,
  getActor,
  checkRateLimit = () => true,
  service,
}: GatewayHttpDependencies) {
  async function handle(request: Request, action: (config: GatewayConfig) => Promise<Response>): Promise<Response> {
    let config: GatewayConfig | null;
    try {
      config = getConfig();
    } catch {
      return failure(503);
    }
    if (!config) return failure(404);

    try {
      const requestUrl = new URL(request.url);
      const host = request.headers.get("Host");
      // Next can synthesize the URL from its bound address. The original Host must also agree when present.
      if (requestUrl.origin !== config.returnOrigin || (config.mode === HOSTED_GATEWAY_MODE && host === null) ||
          (host !== null && host.toLowerCase() !== requestUrl.host)) {
        return failure(404);
      }
      return await action(config);
    } catch (error) {
      return serviceFailure(error);
    }
  }

  function mutate<T extends { expectedBuyerId: string }>(
    request: Request,
    schema: z.ZodType<T>,
    action: (input: T, buyerId: string) => Promise<Response>,
  ): Promise<Response> {
    return handle(request, async ({ returnOrigin }) => {
      if (request.method !== "POST") return failure(405, { Allow: "POST" });
      if (request.headers.get("Origin") !== returnOrigin) return failure(403);
      const mediaType = request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
      if (mediaType !== "application/json") return failure(415);

      const buyer = uuid.safeParse(await getActor());
      if (!buyer.success) return failure(401);
      const input = schema.safeParse(parseJson(await readBody(request, POST_BODY_LIMIT)));
      if (!input.success) return failure(400);
      if (input.data.expectedBuyerId !== buyer.data) return failure(409);
      return action(input.data, buyer.data);
    });
  }

  function read(request: Request, orderId: string, lookup: "getOrder" | "getContent"): Promise<Response> {
    return handle(request, async (settings) => {
      if (request.method !== "GET" && request.method !== "HEAD") return failure(405, { Allow: "GET, HEAD" });
      const order = uuid.safeParse(orderId);
      if (!order.success) return failure(404);
      const buyer = uuid.safeParse(await getActor());
      if (!buyer.success) return failure(404);
      // Hosted content verifies canonical provider state and can reconcile expiry.
      // It shares the mutation budget; plain status and local reads stay read-only.
      if (lookup === "getContent" && settings.mode === HOSTED_GATEWAY_MODE &&
          !(await checkRateLimit(buyer.data, "reconcile"))) {
        return failure(429, { "Retry-After": "60" });
      }
      const result = await service[lookup](buyer.data, order.data);
      return result === null ? failure(404) : json(result);
    });
  }

  return {
    offer: (request: Request) => handle(request, async () => {
      if (request.method !== "GET" && request.method !== "HEAD") return failure(405, { Allow: "GET, HEAD" });
      if (!service.getOffer) return failure(404);
      const buyer = uuid.safeParse(await getActor());
      if (!buyer.success) return failure(404);
      let value: unknown;
      try {
        value = await service.getOffer(buyer.data);
      } catch (error) {
        if (error && typeof error === "object" && "status" in error && "code" in error &&
            typeof error.code === "string" && (error.status === 401 || error.status === 403)) return failure(404);
        throw error;
      }
      const result = offerOutput.safeParse(value);
      return !result.success || result.data.buyerId !== buyer.data ? failure(404) : json(result.data);
    }),
    create: (request: Request) => mutate(request, checkoutInput, async (input, buyerId) => {
      if (!(await checkRateLimit(buyerId, "checkout"))) return failure(429);
      return json(await service.createCheckout({ ...input, expectedBuyerId: buyerId }));
    }),
    status: (request: Request, orderId: string) => read(request, orderId, "getOrder"),
    content: (request: Request, orderId: string) => read(request, orderId, "getContent"),
    reconcile: (request: Request, orderId: string) => mutate(request, reconcileInput, async ({ checkoutSessionId }, buyerId) => {
      const order = uuid.safeParse(orderId);
      if (!order.success) return failure(404);
      if (!(await checkRateLimit(buyerId, "reconcile"))) return failure(429);
      const result = checkoutSessionId === undefined
        ? await service.reconcile(buyerId, order.data)
        : await service.reconcile(buyerId, order.data, checkoutSessionId);
      return result === null ? failure(404) : json(result);
    }),
    webhook: (request: Request) => handle(request, async () => {
      if (request.method !== "POST") return failure(405, { Allow: "POST" });
      const signature = request.headers.get("Paymongo-Signature");
      if (!signature) return failure(400);
      const raw = await readBody(request, WEBHOOK_BODY_LIMIT);
      return json(await service.webhook(raw, signature));
    }),
  };
}

export type GatewayHttp = ReturnType<typeof createGatewayHttp>;
