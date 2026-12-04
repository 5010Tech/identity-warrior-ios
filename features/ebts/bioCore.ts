import AsyncStorage from "@react-native-async-storage/async-storage";
import { sha256 } from "@noble/hashes/sha2";
import * as SecureStore from "expo-secure-store";
import { logEvent, tcnTail } from "@/util/fieldLog";
import IwNetwork from "@/modules/iw-network";
import { tHelper } from "@/translations/translationHelper";
import { fromBase64, toBase64 } from "./nist";
import { utf8ToText } from "./readEbts";
import {
  AbisResult,
  describeResponse,
  effectiveType,
  looksLikeText,
  responseText,
  resultOfType,
  StoredResponse,
  worseType,
} from "./responses";

/**
 * BioCore submission, following the Android app's BioCoreManager:
 *   1. POST /api/v1/sessions                 device credential -> access token
 *   2. POST /api/v1/submissions              { clientReference: TCN }
 *   3. POST .../artifacts                    declare the EFT
 *   4. PUT  .../artifacts/{id}/content       the EFT bytes (SHA-256 checked)
 *   5. POST .../submit
 * Every step is safe to repeat: the TCN is the idempotency key, so a retry
 * picks up the same submission and skips what BioCore already has.
 *
 * Host and port come from ABIS settings; the device credential is read from
 * the Keychain, where the ABIS settings screen stores it.
 */

const CREDENTIAL_KEY = "bioCoreCredential";

export class BioCoreError extends Error {
  code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.name = "BioCoreError";
    this.code = code;
  }
}

/** What a submission's card shows about BioCore. */
export interface BioCoreState {
  /** sent = handed over; completed / failed = BioCore's final word. */
  status: "sending" | "sent" | "completed" | "failed";
  submissionId?: string;
  encounterId?: string;
  error?: string;
  /** What the ABIS answered, or where the transaction stands without one. */
  result?: AbisResult;
  /** The most serious BioCore responseType received so far. */
  worstType?: number;
  /** The last response fetched: the next check asks for those after it. */
  cursor?: number;
  /** How many responses are kept with the transaction. */
  responseCount?: number;
  /** ISO date-time the first response was fetched. */
  responseAt?: string;
  /** A response has arrived that has not been opened yet: the card blinks. */
  unread?: boolean;
  /** A response is waiting that this build of the app cannot download. */
  needsBuild?: boolean;
}

interface Config {
  base: string;
  credential: string;
  /** ABIS settings: accept the server's certificate as it is. */
  allowSelfSigned?: boolean;
}

interface Reply {
  status: number;
  ok: boolean;
  text: string;
  /** The reply as bytes, when they were asked for and could be had. */
  bytes?: Uint8Array;
}

/** Tells a certificate refusal from a server that could not be reached. */
const networkProblem = (error: unknown, selfSigned: boolean) => {
  const code = Number(/E_NETWORK_(-?\d+)/.exec(String((error as any)?.code))?.[1]);
  // NSURLErrorSecureConnectionFailed .. ClientCertificateRequired
  if (code <= -1200 && code >= -1206) {
    return new BioCoreError(tHelper("bioCoreCertRefused"));
  }
  if (!code && selfSigned && !IwNetwork) {
    return new BioCoreError(tHelper("bioCoreNeedsBuild"));
  }
  return new BioCoreError(tHelper("bioCoreUnreachable"));
};

/**
 * One HTTPS request. With "allow self-signed certificate" on it goes through
 * the app's own native request, which accepts the BioCore host's certificate
 * as it is; otherwise the normal fetch, with the normal certificate checks.
 */
const send = async (
  config: Config,
  url: string,
  method: string,
  headers: Record<string, string>,
  json?: string,
  raw?: Uint8Array,
  binary = false,
): Promise<Reply> => {
  try {
    if (config.allowSelfSigned && IwNetwork) {
      const { status, body, bodyBase64 } = await IwNetwork.request({
        url,
        method,
        headers,
        body: json,
        bodyBase64: raw ? toBase64(raw) : undefined,
        allowSelfSigned: true,
        timeoutSeconds: 120,
        responseBase64: binary || undefined,
      });
      return {
        status,
        ok: status >= 200 && status < 300,
        text: body,
        // Absent on a build from before response files were fetched.
        bytes: binary && bodyBase64 ? fromBase64(bodyBase64) : undefined,
      };
    }
    const response = await fetch(url, {
      method,
      headers,
      // A copy with its own buffer: exactly these bytes and nothing around them.
      body: raw ? (raw.slice().buffer as ArrayBuffer) : json,
    });
    if (binary) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      return {
        status: response.status,
        ok: response.ok,
        text: response.ok ? "" : utf8ToText(bytes),
        bytes,
      };
    }
    return {
      status: response.status,
      ok: response.ok,
      text: await response.text(),
    };
  } catch (error) {
    logEvent(
      "biocore",
      `request did not complete (${String((error as any)?.code ?? "no code")})`,
      error,
    );
    throw networkProblem(error, !!config.allowSelfSigned);
  }
};

/** Just the host: drops any scheme, path or ":port" someone typed in. */
const cleanHost = (host: string) => {
  let h = host.trim().replace(/^https?:\/\//i, "");
  const slash = h.indexOf("/");
  if (slash >= 0) h = h.slice(0, slash);
  if (!h.startsWith("[") && h.split(":").length === 2) h = h.split(":")[0];
  return h;
};

/** The saved BioCore settings, or null when BioCore isn't the chosen ABIS. */
export const getBioCoreConfig = async (): Promise<Config | null> => {
  const raw = await AsyncStorage.getItem("autofill");
  const abis = raw ? JSON.parse(raw)?.abisSettings : undefined;
  if (abis?.system !== "BIOCORE") return null;
  // The build carries no server or credential of its own: both come from
  // the license file (which fills in ABIS settings) or are entered there.
  const host = cleanHost(String(abis.bioCoreHost ?? ""));
  const credential = (
    (await SecureStore.getItemAsync(CREDENTIAL_KEY)) ?? ""
  ).trim();
  if (!host || !credential) {
    throw new BioCoreError(tHelper("bioCoreNotSetUp"));
  }
  // 443 is only the standard HTTPS port, for a port left blank.
  const port = Number(abis.bioCorePort || 443);
  const base =
    !port || port === 443 ? `https://${host}` : `https://${host}:${port}`;
  return { base, credential, allowSelfSigned: !!abis.bioCoreAllowSelfSigned };
};

// One access token is shared until it is about to expire.
let token: { value: string; base: string; expires: number } | undefined;

const describe = (code: number, text: string) => {
  let detail = "";
  try {
    const err = JSON.parse(text);
    const title = err.title ?? err.Title ?? "";
    const d = err.detail ?? err.Detail ?? "";
    detail = d ? (title ? `${title}: ${d}` : d) : title;
  } catch {
    // not JSON
  }
  if (code === 404) return tHelper("bioCore404");
  if (code === 403) return tHelper("bioCore403");
  return `BioCore ${code}${detail ? ` - ${detail}` : ""}`;
};

const openSession = async (config: Config, forceNew: boolean) => {
  const { base, credential } = config;
  if (
    !forceNew &&
    token &&
    token.base === base &&
    token.expires - Date.now() > 60_000
  ) {
    return token.value;
  }
  const response = await send(
    config,
    `${base}/api/v1/sessions`,
    "POST",
    { "Content-Type": "application/json" },
    JSON.stringify({ deviceCredential: credential }),
  );
  const { text } = response;
  if (!response.ok) throw new BioCoreError(describe(response.status, text), response.status);
  const session = JSON.parse(text);
  const expires = Date.parse(session.expiresAtUtc ?? "");
  token = {
    value: session.accessToken,
    base,
    expires: Number.isNaN(expires) ? Date.now() + 5 * 60_000 : expires,
  };
  return token.value;
};

/** One API call, with the bearer token; a 401 gets one retry on a new session. */
const authorized = async (
  config: Config,
  method: string,
  path: string,
  json?: object,
  raw?: Uint8Array,
  binary = false,
): Promise<Reply> => {
  for (let attempt = 0; ; attempt += 1) {
    const bearer = await openSession(config, attempt > 0);
    const headers: Record<string, string> = { Authorization: `Bearer ${bearer}` };
    let body: string | undefined;
    if (raw) {
      headers["Content-Type"] = "application/octet-stream";
    } else if (json) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(json);
    }
    const response = await send(
      config,
      `${config.base}/api/v1${path}`,
      method,
      headers,
      body,
      raw,
      binary,
    );
    if (response.status === 401 && attempt === 0) continue;
    if (!response.ok) {
      throw new BioCoreError(
        describe(response.status, response.text),
        response.status,
      );
    }
    return response;
  }
};

/** An API call whose reply is JSON. */
const call = async (
  config: Config,
  method: string,
  path: string,
  json?: object,
  raw?: Uint8Array,
): Promise<Record<string, any>> => {
  const { text } = await authorized(config, method, path, json, raw);
  return text.trim() ? JSON.parse(text) : {};
};

const isSent = (status?: string) =>
  status === "submitted" || status === "processing" || status === "completed";

const failureText = (s: Record<string, any>) => {
  const code = s.lastErrorCode ?? "";
  const message = s.lastError ?? "";
  if (!code && !message) return tHelper("bioCoreFailed");
  return code && message ? `${code}: ${message}` : code || message;
};

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** Sends one EBTS file. Resolves with what BioCore said; throws on failure. */
export const submitToBioCore = async (
  config: Config,
  tcn: string,
  eft: Uint8Array,
): Promise<BioCoreState> => {
  logEvent("biocore", `submitting ${tcnTail(tcn)}`);
  const created = await call(config, "POST", "/submissions", {
    clientReference: tcn,
  });
  const submissionId: string = created.submissionId;
  const path = `/submissions/${submissionId}`;
  if (isSent(created.status)) {
    // Already sent on an earlier attempt whose reply was lost.
    return { status: "sent", submissionId, encounterId: created.encounterId };
  }
  if (created.status === "failed") throw new BioCoreError(failureText(created));

  // The EFT: skip it if BioCore already has it, finish it if it was declared.
  const existing = (created.artifacts ?? []).find(
    (a: Record<string, any>) => a.purpose === "original-eft",
  );
  if (existing?.uploadState !== "ready") {
    try {
      const artifactId =
        existing?.uploadState === "pending" && existing.artifactId
          ? existing.artifactId
          : (
              await call(config, "POST", `${path}/artifacts`, {
                purpose: "original-eft",
                fileName: `${tcn}.eft`,
                mediaType: "application/octet-stream",
              })
            ).artifactId;
      const uploaded = await call(
        config,
        "PUT",
        `${path}/artifacts/${artifactId}/content`,
        undefined,
        eft,
      );
      if (String(uploaded.sha256 ?? "").toLowerCase() !== hex(sha256(eft))) {
        throw new BioCoreError(tHelper("bioCoreUploadMismatch"));
      }
    } catch (error) {
      // 409: the content was already finalized by an earlier attempt.
      if (!(error instanceof BioCoreError && error.code === 409)) throw error;
    }
  }

  let encounterId: string | undefined;
  try {
    encounterId = (await call(config, "POST", `${path}/submit`)).encounterId;
  } catch (error) {
    // 409: already submitted; confirm it with the status.
    if (!(error instanceof BioCoreError && error.code === 409)) throw error;
    const status = await call(config, "GET", `${path}/status`);
    if (!isSent(status.status)) {
      throw new BioCoreError(status.lastError ? failureText(status) : error.message, 409);
    }
    encounterId = status.encounterId;
  }
  logEvent("biocore", `submitted ${tcnTail(tcn)}`);
  return { status: "sent", submissionId, encounterId };
};

const PAGE = 100;

/**
 * Fetches what the ABIS has answered since the last check, following the
 * Android app (BioCoreManager.pollResponses): each response file is
 * downloaded and handed back to be kept with the transaction, and the
 * transaction takes the most serious verdict among them. With no response
 * yet, BioCore's status says whether it failed, finished without a search,
 * or is still waiting on the ABIS.
 */
export const fetchBioCoreResponses = async (
  config: Config,
  tcn: string,
  state: BioCoreState,
): Promise<{ state: BioCoreState; added: StoredResponse[] }> => {
  if (!state.submissionId) return { state, added: [] };
  const path = `/submissions/${state.submissionId}`;
  const added: StoredResponse[] = [];
  let cursor = state.cursor ?? 0;
  let worst = state.worstType ?? 0;
  let needsBuild = false;

  for (let more = true; more; ) {
    const page = await call(
      config,
      "GET",
      `${path}/responses?afterResponseId=${cursor}&limit=${PAGE}`,
    );
    const items: Record<string, any>[] = Array.isArray(page)
      ? page
      : (page.items ?? page.responses ?? []);
    more = items.length >= PAGE;
    for (const item of items) {
      const id = Number(item.responseId);
      if (!Number.isFinite(id)) {
        logEvent("biocore", `${tcnTail(tcn)}: a response without a usable id`);
        more = false;
        break;
      }
      const mediaType = String(item.mediaType ?? "");
      const fileName = String(item.fileName ?? "");
      const reply = await authorized(
        config,
        "GET",
        `${path}/responses/${id}/content`,
        undefined,
        undefined,
        true,
      );
      const stored: StoredResponse = {
        id,
        fileName,
        mediaType,
        type: Number(item.responseType) || 0,
        receivedAt: item.receivedAtUtc ? String(item.receivedAtUtc) : undefined,
      };
      if (reply.bytes?.length) {
        if (looksLikeText(mediaType, reply.bytes.subarray(0, 64))) {
          stored.text = responseText(reply.bytes);
        } else {
          stored.ebts = toBase64(reply.bytes);
        }
      } else if (reply.text.trim()) {
        // An older build hands back text only, which an XML response is.
        stored.text = reply.text;
      } else {
        // A file that is not text, on a build that cannot hand back bytes.
        // Left on the server: the next check, on a newer build, fetches it.
        logEvent(
          "biocore",
          `${tcnTail(tcn)}: response ${id} (${mediaType || "no type"}, ` +
            `${item.sizeBytes ?? "?"} bytes) needs the updated build`,
        );
        needsBuild = true;
        more = false;
        break;
      }
      added.push(stored);
      cursor = id;
      // Stored as what it counts as, so the details agree with the card.
      stored.type = effectiveType(stored);
      worst = worseType(worst, stored.type);
      // The shape of the response only, never what it says.
      const extension = /\.([A-Za-z0-9]{1,5})$/.exec(fileName)?.[1] ?? "none";
      logEvent(
        "biocore",
        `${tcnTail(tcn)}: response ${id}, type ${stored.type}, ` +
          `${mediaType || "no media type"}, ${item.sizeBytes ?? "?"} bytes, ` +
          `.${extension}: ${describeResponse(stored)}`,
      );
    }
  }

  if (worst) {
    // Answered before, and nothing new since.
    if (!added.length && !!state.needsBuild === needsBuild) {
      return { state, added };
    }
    return {
      added,
      state: {
        ...state,
        status: "completed",
        error: undefined,
        result: resultOfType(worst),
        worstType: worst,
        cursor,
        responseCount: (state.responseCount ?? 0) + added.length,
        responseAt: state.responseAt ?? new Date().toISOString(),
        unread: added.length ? true : state.unread,
        needsBuild: needsBuild || undefined,
      },
    };
  }

  // Nothing back yet: what does BioCore say about the submission itself?
  const status = await call(config, "GET", `${path}/status`);
  let next: BioCoreState = { ...state, needsBuild: needsBuild || undefined };
  if (status.status === "failed") {
    next = { ...next, status: "failed", error: failureText(status) };
  } else if (status.status === "completed") {
    const dispatched = Array.isArray(status.dispatches) && status.dispatches.length > 0;
    const searched = status.localProcessing?.search?.status !== "not-selected";
    next = {
      ...next,
      status: "completed",
      result: !dispatched && !searched ? "notSearched" : "awaiting",
    };
  }
  const same =
    next.status === state.status &&
    next.result === state.result &&
    next.error === state.error &&
    !!next.needsBuild === !!state.needsBuild;
  if (!same) {
    logEvent(
      "biocore",
      `${tcnTail(tcn)}: no response yet, BioCore says ${String(status.status)}` +
        (next.result ? ` (${next.result})` : ""),
    );
  }
  return { state: same ? state : next, added };
};
