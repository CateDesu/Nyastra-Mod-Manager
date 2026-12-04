import * as bbcode from "bbcode-to-react";
import DOMPurify from "dompurify";
import type * as React from "react";

import { decodeHTML } from "../../util/util";
import BrTag from "./BrTag";
import FontTag from "./FontTag";
import HeadingTag from "./HeadingTag";
import IdentityTag from "./IdentityTag";
import LineTag from "./LineTag";
import LinkTag from "./LinkTag";
import MoreTag from "./MoreTag";
import SizeTag from "./SizeTag";
import SpoilerTag from "./SpoilerTag";
import StyleTag from "./StyleTag";
import SvgTag from "./SvgTag";
import TooltipTag from "./TooltipTag";
import YoutubeTag from "./YoutubeTag";

/**
 * options that can be passed into the bbcode parser to configure how bbcode
 * tags are being translated.
 */
export interface IBBCodeContext {
  /**
   * callbacks that can be triggered through the [link] or [url] tags
   * callback functions registered here can be triggered with
   * [url=cb://<callback name>/<arg1>/<arg2>/...] (arguments are optional of course)
   */
  callbacks?: { [name: string]: (...args: unknown[]) => void };
  /**
   * Allows local file links in trusted program text.
   */
  allowLocal?: boolean;
}

const fullParser = new bbcode.Parser();

fullParser.registerTag("size", SizeTag);
fullParser.registerTag("br", BrTag);
fullParser.registerTag("email", LinkTag);
fullParser.registerTag("link", LinkTag);
fullParser.registerTag("url", LinkTag);
fullParser.registerTag("spoiler", SpoilerTag);
fullParser.registerTag("font", FontTag);
fullParser.registerTag("youtube", YoutubeTag);
fullParser.registerTag("line", LineTag);
fullParser.registerTag("heading", HeadingTag);
fullParser.registerTag("svg", SvgTag);
fullParser.registerTag("more", MoreTag);
fullParser.registerTag("tooltip", TooltipTag);
fullParser.registerTag("style", StyleTag);

const stripParser = new bbcode.Parser();
stripParser.registerTag("br", BrTag);
[
  "size",
  "email",
  "font",
  "link",
  "url",
  "spoiler",
  "font",
  "youtube",
  "line",
  "heading",
  "svg",
  "b",
  "u",
  "style",
].forEach((tag) => stripParser.registerTag(tag, IdentityTag));

export function preProcess(input: string): string {
  return decodeHTML(input.replace(/<br *\/?>/g, "[br][/br]"));
}

function renderBBCode(input: string, context?: unknown): React.ReactChild[] {
  if (input === undefined) {
    return [""];
  }

  if (context !== undefined) {
    return fullParser["renderer"].context(context, () => fullParser.toReact(preProcess(input)));
  } else {
    return fullParser.toReact(preProcess(input));
  }
}

export function stripBBCode(input: string): string {
  if (input === undefined) {
    return "";
  }

  return stripParser
    .toReact(preProcess(input))
    .filter((line) => typeof line === "string")
    .join("");
}

export function bbcodeToHTML(input: string): string {
  const res: string | string[] = fullParser.toHTML(preProcess(input));
  return DOMPurify.sanitize(Array.isArray(res) ? res.join("") : res, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ["target"],
  });
}

export default renderBBCode;
