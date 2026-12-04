import { parseEbtsText, utf8ToText } from "./readEbts";
import { fromBase64 } from "./nist";

/**
 * What an ABIS said about a transaction, as BioCore hands it back, following
 * the Android app (BioCoreManager.downloadResponses and parseResponse).
 *
 * BioCore lists a submission's responses and serves each as a file: DoD ABIS
 * XML, or an EBTS response file. Each is kept as it came, and read for the
 * screen when it is shown.
 */

/** BioCore's verdict on a transaction, or where it stands without one. */
export type AbisResult =
  | "match"
  | "noMatch"
  | "alert"
  | "error"
  | "indeterminate"
  /** BioCore finished and sent it on; nothing has come back yet. */
  | "awaiting"
  /** BioCore finished without sending it to a matcher or searching. */
  | "notSearched";

/** One response file, as kept (encrypted) with its transaction. */
export interface StoredResponse {
  id: number;
  fileName: string;
  mediaType: string;
  /** BioCore responseType: 1 match, 2 no match, 3 alert, 4 error, 5 indeterminate. */
  type: number;
  /** ISO date-time BioCore received it. */
  receivedAt?: string;
  /** An XML (or other text) response. */
  text?: string;
  /** An EBTS response file, base64. */
  ebts?: string;
}

/** One answer for the screen: a verdict and what the ABIS said with it. */
export interface ParsedResponse {
  result: AbisResult;
  /** Label and value, in the order the response gave them. */
  rows: [string, string][];
  remark?: string;
  /** The identity history (rap sheet) text, shown as it came. */
  rapSheet?: string;
  /** The response as it came, when it could not be read as either kind. */
  raw?: string;
}

export const resultOfType = (type: number): AbisResult =>
  type === 1
    ? "match"
    : type === 3
      ? "alert"
      : type === 4
        ? "error"
        : type === 5
          ? "indeterminate"
          : "noMatch";

// Alert over match over error over no match or indeterminate.
const RANK: Record<number, number> = { 1: 3, 2: 1, 3: 4, 4: 2, 5: 1 };

/** The more serious of two BioCore response types (0 = none yet). */
export const worseType = (current: number, type: number) =>
  (RANK[type] ?? 0) > (RANK[current] ?? -1) ? type : current;

/** True when a response file is text (XML), going by its type or its start. */
export const looksLikeText = (mediaType: string, start: Uint8Array) => {
  const media = mediaType.toLowerCase();
  if (media.includes("xml") || media.startsWith("text/") || media.includes("json")) {
    return true;
  }
  let i = 0;
  while (i < start.length && (start[i] === 0x20 || (start[i] >= 0x09 && start[i] <= 0x0d))) {
    i += 1;
  }
  // "<", with or without a byte-order mark before it.
  if (start[i] === 0xef && start[i + 1] === 0xbb && start[i + 2] === 0xbf) i += 3;
  return start[i] === 0x3c;
};

// ---------------------------------------------------------------- XML

interface XmlNode {
  name: string;
  attributes: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

const unescapeXml = (text: string) =>
  text.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (whole, name: string) => {
    if (name[0] === "#") {
      const code =
        name[1] === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name] ?? whole;
  });

/**
 * A small reader for the response's XML: elements, attributes and text. No
 * DTDs or entities beyond the five built-in ones are followed, so nothing
 * outside the document is ever fetched or expanded.
 */
export const parseXml = (source: string): XmlNode | null => {
  const root: XmlNode = { name: "", attributes: {}, children: [], text: "" };
  const stack = [root];
  const token = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<![^>]*>|<\/([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let match: RegExpExecArray | null;
  while ((match = token.exec(source))) {
    const top = stack[stack.length - 1];
    if (match[1] !== undefined) {
      top.text += match[1];
    } else if (match[2] !== undefined) {
      // A closing tag that does not match what is open: not XML we can read.
      if (stack.length < 2 || top.name !== match[2]) return null;
      stack.pop();
    } else if (match[3] !== undefined) {
      const node: XmlNode = { name: match[3], attributes: {}, children: [], text: "" };
      const pair = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let attribute: RegExpExecArray | null;
      while ((attribute = pair.exec(match[4] ?? ""))) {
        node.attributes[attribute[1]] = unescapeXml(attribute[2] ?? attribute[3] ?? "");
      }
      top.children.push(node);
      if (!match[5]) stack.push(node);
    } else if (match[6] !== undefined) {
      top.text += unescapeXml(match[6]);
    }
  }
  return stack.length === 1 && root.children.length ? root.children[0] : null;
};

/** A tag's local name, without any namespace prefix. */
const local = (name: string) => name.slice(name.indexOf(":") + 1);

const allText = (node: XmlNode): string =>
  node.text + node.children.map(allText).join("");

const findAll = (node: XmlNode, name: string, into: XmlNode[] = []) => {
  for (const child of node.children) {
    if (local(child.name) === name) into.push(child);
    findAll(child, name, into);
  }
  return into;
};

/** Each line trimmed, as the Android app shows a remark. */
const tidy = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .trim();

/**
 * A DoD ABIS XML response. Its Sensors list holds the submitted record
 * first, then one Sensor for each record it matched: one Sensor alone is a
 * no-match; each one after the first is a match, or an alert when the
 * remark says so or the record's SRF is "I".
 */
const parseXmlResponse = (text: string): ParsedResponse[] | null => {
  const root = parseXml(text);
  if (!root) return null;
  const remarkNode = findAll(root, "Remark")[0];
  const remark = remarkNode ? tidy(allText(remarkNode)) : undefined;
  const sensors = findAll(root, "Sensor");
  if (!sensors.length) return null;

  const read = (sensor: XmlNode, result: AbisResult): ParsedResponse => {
    const rows: [string, string][] = [];
    let rapSheet: string | undefined;
    let srf = "";
    for (const field of sensor.children) {
      const description = field.attributes.description;
      if (description === undefined) continue;
      const value = allText(field).trim();
      const tag = local(field.name);
      if (tag === "ERS") rapSheet = value;
      else rows.push([description, value]);
      if (tag === "SRF") srf = value;
    }
    const alert =
      result === "match" && (srf === "I" || !!remark?.includes("***Alert"));
    return {
      result: alert ? "alert" : result,
      rows: rows.filter(([, value]) => !!value),
      remark,
      rapSheet: rapSheet || undefined,
    };
  };

  return sensors.length === 1
    ? [read(sensors[0], "noMatch")]
    : sensors.slice(1).map((sensor) => read(sensor, "match"));
};

// ---------------------------------------------------------------- EBTS

/** An EBTS response file: its Type-1 and Type-2 fields. */
const parseEbtsResponse = (
  file: Uint8Array,
  result: AbisResult,
): ParsedResponse | null => {
  const fields = parseEbtsText(file);
  if (!fields.size) return null;
  // A field as one line: items and subfields joined.
  const value = (tag: string) =>
    (fields.get(tag) ?? [])
      .map((subfield) => subfield.join(" ").trim())
      .filter(Boolean)
      .join("\n");
  const rows: [string, string][] = (
    [
      ["1.04 TOT", "1.4"],
      ["1.05 DAT", "1.5"],
      ["1.07 DAI", "1.7"],
      ["1.08 ORI", "1.8"],
      ["1.09 TCN", "1.9"],
      ["1.10 TCR", "1.10"],
      ["2.006 ATN", "2.6"],
      ["2.018 NAM", "2.18"],
      ["2.059 SRF", "2.59"],
    ] as const
  ).map(([label, tag]) => [label, value(tag)]);
  return {
    result,
    rows: rows.filter(([, text]) => !!text),
    remark: value("2.60") || undefined,
    rapSheet: value("2.75") || undefined,
  };
};

/**
 * Reads one kept response into what the screen shows: one answer or more.
 * When BioCore called the response an Alert, every answer in it says so,
 * even if the file itself does not carry the alert marker (as on Android).
 */
export const parseResponse = (stored: StoredResponse): ParsedResponse[] => {
  const parsed = readResponse(stored);
  return stored.type === 3
    ? parsed.map((answer) => ({ ...answer, result: "alert" as const }))
    : parsed;
};

/**
 * The BioCore responseType to count a response as: BioCore's own, raised to
 * Alert (3) when BioCore called it a match but the file itself marks an
 * alert (a record whose SRF is "I", or a remark that says ***Alert).
 */
export const effectiveType = (stored: StoredResponse) =>
  stored.type === 1 &&
  readResponse(stored).some(({ result }) => result === "alert")
    ? 3
    : stored.type;

const readResponse = (stored: StoredResponse): ParsedResponse[] => {
  const result = resultOfType(stored.type);
  try {
    if (stored.ebts) {
      const parsed = parseEbtsResponse(fromBase64(stored.ebts), result);
      if (parsed) return [parsed];
      return [{ result, rows: [] }];
    }
    const text = stored.text ?? "";
    const parsed = parseXmlResponse(text);
    if (parsed?.length) return parsed;
    return [{ result, rows: [], raw: text.trim() || undefined }];
  } catch {
    return [{ result, rows: [], raw: stored.text?.trim() || undefined }];
  }
};

/**
 * What kind of response this is, for the log: its shape only (tag and field
 * names), never what it says.
 */
export const describeResponse = (stored: StoredResponse): string => {
  try {
    if (stored.ebts) {
      const fields = parseEbtsText(fromBase64(stored.ebts));
      const tot = (fields.get("1.4")?.[0]?.[0] ?? "?").trim();
      return `EBTS ${tot}, fields ${[...fields.keys()].join(" ")}`;
    }
    const root = parseXml(stored.text ?? "");
    if (!root) return "text, not readable as XML";
    const sensors = findAll(root, "Sensor");
    const tags = sensors[0]?.children.map((child) => local(child.name)) ?? [];
    return (
      `XML <${local(root.name)}>, ${sensors.length} sensor(s), ` +
      `remark ${findAll(root, "Remark").length ? "yes" : "no"}` +
      (tags.length ? `, tags ${tags.join(" ")}` : `, children ${root.children.map((c) => local(c.name)).join(" ")}`)
    );
  } catch {
    return "unreadable";
  }
};

/** Bytes of a response as text (XML is UTF-8). */
export const responseText = (bytes: Uint8Array) =>
  utf8ToText(bytes).replace(/^﻿/, "");
