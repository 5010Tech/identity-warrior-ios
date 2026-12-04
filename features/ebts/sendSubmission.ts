import { logEvent } from "@/util/fieldLog";
import {
  BioCoreState,
  fetchBioCoreResponses,
  getBioCoreConfig,
  submitToBioCore,
} from "./bioCore";
import type { AbisResult } from "./responses";
import { getNrtioConfig, NrtioState, submitToNrtio } from "./nrtio";
import {
  DodSubmission,
  listSubmissions,
  readSubmissionFile,
  storeResponses,
  updateSubmission,
} from "./vault";

const listeners = new Set<() => void>();
/** Calls back whenever a transaction's BioCore state has been updated. */
export const watchSubmissions = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const changed = () => listeners.forEach((listener) => listener());

/** Keeps the NRTIO outcome on the transaction's card. */
const recordNrtio = async (
  submission: DodSubmission,
  nrtio: NrtioState,
): Promise<DodSubmission> => {
  const updated = { ...submission, nrtio };
  await updateSubmission(updated).catch(() => undefined);
  changed();
  return updated;
};

/** bad = red, good = green, pending = grey. */
export type Tone = "bad" | "pending" | "good";

/**
 * The result colours of the Android app's cards: an alert (the person is
 * wanted for something) is red; a plain match (the person has been
 * submitted before) and a no-match are greens.
 */
export const ALERT_RED = "#FF0000";
export const MATCH_GREEN = "#198754";
export const NO_MATCH_GREEN = "#00CC00";

/**
 * How each ABIS answer reads on a card. Those with a colour of their own
 * are results: the card takes a border in that colour.
 */
export const RESULTS: Record<
  AbisResult,
  { label: ResultLabel; tone: Tone; color?: string }
> = {
  alert: { label: "abisAlert", tone: "bad", color: ALERT_RED },
  match: { label: "abisMatch", tone: "good", color: MATCH_GREEN },
  noMatch: { label: "abisNoMatch", tone: "good", color: NO_MATCH_GREEN },
  error: { label: "abisError", tone: "bad" },
  indeterminate: { label: "abisIndeterminate", tone: "pending" },
  awaiting: { label: "abisAwaiting", tone: "pending" },
  notSearched: { label: "abisNotSearched", tone: "pending" },
};

type ResultLabel =
  | "abisAlert"
  | "abisMatch"
  | "abisNoMatch"
  | "abisError"
  | "abisIndeterminate"
  | "abisAwaiting"
  | "abisNotSearched";

/**
 * What a card says about where its transaction went: the label, whether that
 * is good, bad or still under way, the failure reason, whether it has been
 * delivered (so Resubmit is no longer offered), the result's own colour if
 * it is a result, and whether a response is waiting to be read.
 */
export const deliveryOf = ({ bioCore, nrtio }: DodSubmission) => {
  if (nrtio) {
    return {
      label: {
        sending: "nrtioSending",
        sent: "nrtioSent",
        failed: "nrtioFailed",
      }[nrtio.status] as "nrtioSending" | "nrtioSent" | "nrtioFailed",
      tone: (nrtio.status === "failed"
        ? "bad"
        : nrtio.status === "sending"
          ? "pending"
          : "good") as Tone,
      error: nrtio.status === "failed" ? nrtio.error : undefined,
      delivered: nrtio.status === "sent",
    };
  }
  if (bioCore) {
    // Once BioCore has it, the card says what the ABIS answered.
    const answered =
      bioCore.status === "completed" && bioCore.result
        ? RESULTS[bioCore.result]
        : undefined;
    if (answered) {
      return {
        ...answered,
        error: undefined,
        delivered: true,
        unread: !!bioCore.unread,
      };
    }
    if (bioCore.needsBuild && bioCore.status !== "failed") {
      return {
        label: "abisNeedsBuild" as const,
        tone: "pending" as Tone,
        error: undefined,
        delivered: true,
      };
    }
    return {
      label: {
        sending: "bioCoreSending",
        sent: "bioCoreSent",
        completed: "bioCoreCompleted",
        failed: "bioCoreFailed",
      }[bioCore.status] as
        | "bioCoreSending"
        | "bioCoreSent"
        | "bioCoreCompleted"
        | "bioCoreFailed",
      tone: (bioCore.status === "failed"
        ? "bad"
        : bioCore.status === "sending"
          ? "pending"
          : "good") as Tone,
      error: bioCore.status === "failed" ? bioCore.error : undefined,
      delivered: bioCore.status === "sent" || bioCore.status === "completed",
    };
  }
  return null;
};

/**
 * Sends a stored transaction to the ABIS chosen in settings (NRTIO or
 * BioCore) and records the outcome on its card. Never throws: a failure is
 * kept on the card, where Resubmit tries again.
 */
export const sendSubmission = async (
  submission: DodSubmission,
): Promise<DodSubmission> => {
  // NRTIO, when that is the ABIS in settings.
  let nrtioConfig: Awaited<ReturnType<typeof getNrtioConfig>> = null;
  try {
    nrtioConfig = await getNrtioConfig();
  } catch (error) {
    return recordNrtio(submission, {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (nrtioConfig) {
    await recordNrtio(submission, { status: "sending" });
    try {
      return await recordNrtio(
        submission,
        await submitToNrtio(
          nrtioConfig,
          submission.tcn,
          await readSubmissionFile(submission.tcn),
        ),
      );
    } catch (error) {
      logEvent("nrtio", "submission failed", error);
      return recordNrtio(submission, {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  let bioCore: BioCoreState;
  try {
    const config = await getBioCoreConfig();
    if (!config) return submission; // another ABIS, or none
    await updateSubmission({
      ...submission,
      bioCore: { ...submission.bioCore, status: "sending" },
    });
    changed();
    bioCore = await submitToBioCore(
      config,
      submission.tcn,
      await readSubmissionFile(submission.tcn),
    );
  } catch (error) {
    logEvent("biocore", "submission failed", error);
    bioCore = {
      ...submission.bioCore,
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const updated = { ...submission, bioCore };
  await updateSubmission(updated).catch(() => undefined);
  changed();
  return updated;
};

/** The card has been opened: its responses count as read, and it stops blinking. */
export const markRead = async (submission: DodSubmission) => {
  if (!submission.bioCore?.unread) return;
  await updateSubmission({
    ...submission,
    bioCore: { ...submission.bioCore, unread: undefined },
  }).catch(() => undefined);
  changed();
};

const HOUR_MS = 60 * 60 * 1000;

/**
 * True while BioCore may still have something new for a transaction: until
 * the ABIS has answered, and for an hour after its first answer, since more
 * (an identity history after the match, say) can follow.
 */
const stillOpen = ({ bioCore }: DodSubmission) => {
  if (!bioCore?.submissionId) return false;
  if (bioCore.status !== "sent" && bioCore.status !== "completed") return false;
  if (bioCore.result === "notSearched") return false;
  if (!bioCore.responseAt) return true;
  return Date.now() - new Date(bioCore.responseAt).getTime() < HOUR_MS;
};

/**
 * Asks BioCore about a sent transaction and fetches any new ABIS responses;
 * returns it updated if anything changed.
 */
export const refreshSubmission = async (
  submission: DodSubmission,
): Promise<DodSubmission> => {
  if (!submission.bioCore || !stillOpen(submission)) return submission;
  try {
    const config = await getBioCoreConfig();
    if (!config) return submission;
    const { state, added } = await fetchBioCoreResponses(
      config,
      submission.tcn,
      submission.bioCore,
    );
    if (state === submission.bioCore) return submission;
    // The responses first: the card must never point past what is kept.
    if (added.length) await storeResponses(submission.tcn, added);
    const updated = { ...submission, bioCore: state };
    await updateSubmission(updated);
    return updated;
  } catch (error) {
    logEvent("biocore", "response check failed", error);
    return submission;
  }
};

let checking = false;

/**
 * Checks every stored transaction that may have something new. One check at
 * a time; resolves true when a card changed.
 */
export const refreshSubmissions = async (): Promise<boolean> => {
  if (checking) return false;
  checking = true;
  try {
    let any = false;
    for (const submission of await listSubmissions()) {
      if ((await refreshSubmission(submission)) !== submission) any = true;
    }
    return any;
  } catch {
    return false;
  } finally {
    checking = false;
  }
};
