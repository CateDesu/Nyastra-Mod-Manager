// @vitest-environment jsdom

import { describe, expect, it } from "vitest";

import bbcode, { bbcodeToHTML, preProcess, stripBBCode } from ".";
import { decodeHTML } from "../../util/util";

describe("HTML entities in text", () => {
  it("decodes named, decimal and hexadecimal entities in BBCode", () => {
    expect(stripBBCode("[b]&quot;A &amp; B&#33;&#x3f;&quot;[/b]")).toBe('"A & B!?"');
    expect(preProcess("A<br />B")).toBe("A[br][/br]B");
  });

  it("preserves malformed references and leaves markup as text", () => {
    const input = "A & unknown; <b>B</b> &missing; &amp";
    expect(preProcess(input)).toBe(input);
    expect(decodeHTML(input)).toBe(input);
    expect(decodeHTML("A &amp; B")).toBe("A & B");
  });
});

it("keeps web links in BBCode and returns plain text for other schemes", () => {
  expect(bbcode('[url="javascript:void(0)"]sample[/url]')).toEqual(["sample"]);
  expect(bbcode('[url="file:///tmp/sample.txt"]sample[/url]')).toEqual(["sample"]);
  expect(bbcodeToHTML('[url="https://example.com/?a=1&amp;b=2"]sample[/url]')).toContain(
    'href="https://example.com/?a=1&amp;b=2"',
  );
});

it("keeps decoded markup as text in BBCode HTML", () => {
  expect(bbcodeToHTML("&lt;strong&gt;sample&lt;/strong&gt;")).toContain(
    "&lt;strong&gt;sample&lt;/strong&gt;",
  );
});
