import { describe, expect, it, jest } from "@jest/globals";

jest.mock("../vault", () => ({ readSubmissionFile: jest.fn() }));

import { toBase64 } from "../nist";
import {
  describeResponse,
  effectiveType,
  looksLikeText,
  parseResponse,
  parseXml,
  resultOfType,
  worseType,
} from "../responses";

const sensor = (tcn: string, extra = "") =>
  `<Sensor><TCN description="Transaction Control Number">${tcn}</TCN>` +
  `<TOT description="Type of Transaction">SRE</TOT>${extra}</Sensor>`;

const xml = (sensors: string, remark = "") =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<Response>` +
  (remark ? `<Remark>${remark}</Remark>` : "") +
  `<Sensors>${sensors}</Sensors></Response>`;

const stored = (text: string, type = 2) => ({
  id: 1,
  fileName: "r.xml",
  mediaType: "application/xml",
  type,
  text,
});

describe("XML reader", () => {
  it("reads elements, attributes, text and entities", () => {
    const root = parseXml(`<a x="1" y='two &amp; three'><b>T &lt; U</b><c/><![CDATA[<raw>]]></a>`);
    expect(root?.name).toBe("a");
    expect(root?.attributes).toEqual({ x: "1", y: "two & three" });
    expect(root?.children.map((c) => c.name)).toEqual(["b", "c"]);
    expect(root?.children[0].text).toBe("T < U");
    expect(root?.text).toBe("<raw>");
  });
  it("refuses tags that do not close", () => {
    expect(parseXml("<a><b></a>")).toBeNull();
    expect(parseXml("<a>")).toBeNull();
    expect(parseXml("plain words")).toBeNull();
  });
});

describe("DoD ABIS XML response", () => {
  it("is a no-match with one sensor", () => {
    const [only, ...rest] = parseResponse(stored(xml(sensor("A1"))));
    expect(rest).toHaveLength(0);
    expect(only.result).toBe("noMatch");
    expect(only.rows).toEqual([
      ["Transaction Control Number", "A1"],
      ["Type of Transaction", "SRE"],
    ]);
  });
  it("is a match for each sensor after the first", () => {
    const parsed = parseResponse(stored(xml(sensor("A1") + sensor("B2") + sensor("C3")), 1));
    expect(parsed.map((p) => p.result)).toEqual(["match", "match"]);
    expect(parsed[0].rows[0]).toEqual(["Transaction Control Number", "B2"]);
  });
  it("is an alert when the record says I or the remark says so", () => {
    const srf = `<SRF description="Search Results Findings">I</SRF>`;
    expect(parseResponse(stored(xml(sensor("A1") + sensor("B2", srf))))[0].result).toBe("alert");
    const remarked = parseResponse(stored(xml(sensor("A1") + sensor("B2"), "  ***Alert  \n  see record ")));
    expect(remarked[0].result).toBe("alert");
    expect(remarked[0].remark).toBe("***Alert\nsee record");
  });
  it("keeps the rap sheet apart from the rows", () => {
    const ers = `<ERS description="Electronic Rap Sheet">LINE 1\nLINE 2</ERS>`;
    const [parsed] = parseResponse(stored(xml(sensor("A1") + sensor("B2", ers))));
    expect(parsed.rapSheet).toBe("LINE 1\nLINE 2");
    expect(parsed.rows.some(([label]) => label === "Electronic Rap Sheet")).toBe(false);
  });
  it("shows text it cannot read as it came", () => {
    const [parsed] = parseResponse(stored("no search was run", 4));
    expect(parsed.result).toBe("error");
    expect(parsed.raw).toBe("no search was run");
  });
});

describe("EBTS response", () => {
  const FS = "\u001c";
  const GS = "\u001d";
  const file = Uint8Array.from(
    ["1.001:100", "1.004:SRE", "1.008:ORI123", "1.009:TCN9", "1.010:TCR10"].join(GS) + FS +
      ["2.001:50", "2.018:DOE,JANE", "2.059:I", "2.060:MATCH MADE", "2.075:HISTORY TEXT"].join(GS) + FS,
    (char) => char.charCodeAt(0),
  );
  const kept = { id: 2, fileName: "r.eft", mediaType: "application/octet-stream", type: 1, ebts: toBase64(file) };

  it("shows the Type-1 and Type-2 fields", () => {
    const [parsed] = parseResponse(kept);
    expect(parsed.result).toBe("match");
    expect(parsed.rows).toEqual([
      ["1.04 TOT", "SRE"],
      ["1.08 ORI", "ORI123"],
      ["1.09 TCN", "TCN9"],
      ["1.10 TCR", "TCR10"],
      ["2.018 NAM", "DOE,JANE"],
      ["2.059 SRF", "I"],
    ]);
    expect(parsed.remark).toBe("MATCH MADE");
    expect(parsed.rapSheet).toBe("HISTORY TEXT");
  });
  it("describes its shape without what it says", () => {
    const shape = describeResponse(kept);
    expect(shape).toContain("EBTS SRE");
    expect(shape).not.toContain("DOE");
    expect(describeResponse(stored(xml(sensor("SECRET1"))))).not.toContain("SECRET1");
  });
});

describe("verdicts", () => {
  it("names BioCore's response types", () => {
    expect([1, 2, 3, 4, 5, 9].map(resultOfType)).toEqual([
      "match", "noMatch", "alert", "error", "indeterminate", "noMatch",
    ]);
  });
  it("keeps the most serious", () => {
    expect([2, 1, 4, 3, 5].reduce(worseType, 0)).toBe(3);
    expect([2, 5, 4].reduce(worseType, 0)).toBe(4);
    expect([2, 4, 1].reduce(worseType, 0)).toBe(1);
    expect([5].reduce(worseType, 0)).toBe(5);
  });
  it("tells text from an EBTS file", () => {
    const bytes = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));
    expect(looksLikeText("application/xml", bytes("1.001"))).toBe(true);
    expect(looksLikeText("application/octet-stream", bytes("  \n<Response>"))).toBe(true);
    expect(looksLikeText("application/octet-stream", bytes("1.001:100"))).toBe(false);
    expect(looksLikeText("", Uint8Array.from([0xef, 0xbb, 0xbf, 0x3c]))).toBe(true);
  });
});

describe("alert or plain match", () => {
  const srf = `<SRF description="Search Results Findings">I</SRF>`;
  it("says alert throughout when BioCore called it one", () => {
    const parsed = parseResponse(stored(xml(sensor("A1") + sensor("B2") + sensor("C3")), 3));
    expect(parsed.map((p) => p.result)).toEqual(["alert", "alert"]);
  });
  it("counts a match whose file marks an alert as an alert", () => {
    expect(effectiveType(stored(xml(sensor("A1") + sensor("B2", srf)), 1))).toBe(3);
    expect(effectiveType(stored(xml(sensor("A1") + sensor("B2"), "***Alert"), 1))).toBe(3);
  });
  it("leaves a plain match a match", () => {
    expect(effectiveType(stored(xml(sensor("A1") + sensor("B2")), 1))).toBe(1);
    expect(parseResponse(stored(xml(sensor("A1") + sensor("B2")), 1))[0].result).toBe("match");
    expect(effectiveType(stored(xml(sensor("A1")), 2))).toBe(2);
  });
});
