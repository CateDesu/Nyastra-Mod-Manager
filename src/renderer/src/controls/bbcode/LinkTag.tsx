import { fileURLToPath } from "node:url";

import { parseWebUrl } from "@vortex/shared";
import { Tag } from "bbcode-to-react";
import * as React from "react";

import type { IBBCodeContext } from ".";
import { ErrorContext } from "../ErrorBoundary";

class LinkTag extends Tag {
  public toHTML() {
    const url = parseWebUrl(this.linkText());
    if (!url) return this.getContent();

    const href = this.renderer.escape(url.href);
    return this.renderer.context({ linkify: false }, () => [
      `<a href="${href}" target="_blank" rel="noopener noreferrer" title="${href}">`,
      this.getContent(),
      "</a>",
    ]);
  }

  public toReact() {
    const raw = this.linkText();
    const { callbacks, allowLocal }: IBBCodeContext = this.renderer.options;
    const web = parseWebUrl(raw);
    const url = web ?? URL.parse(raw);
    if (!url) return this.getComponents();

    const callback =
      url.protocol === "cb:" && callbacks && Object.hasOwn(callbacks, url.host)
        ? callbacks[url.host]
        : undefined;

    let localPath: string | undefined;
    if (allowLocal && url.protocol === "file:") {
      try {
        localPath = fileURLToPath(url);
      } catch {
        return this.getComponents();
      }
    }

    if (web === null && localPath === undefined && typeof callback !== "function") {
      return this.getComponents();
    }

    return (
      <ErrorContext.Consumer>
        {(context) => (
          <a
            href={url.href}
            onClick={context.safeCB(
              (event: React.MouseEvent<HTMLAnchorElement>) => {
                event.preventDefault();
                if (typeof callback === "function") {
                  const args = url.pathname
                    ? url.pathname.slice(1).split("/").map(decodeURIComponent)
                    : [];
                  callback(...args);
                } else if (localPath !== undefined) {
                  window.api.shell.openFile(localPath);
                } else if (web) {
                  window.api.shell.openUrl(web.href);
                }
              },
              [url.href, callback, localPath],
            )}
            title={typeof callback === "function" ? undefined : url.href}
          >
            {this.getComponents()}
          </a>
        )}
      </ErrorContext.Consumer>
    );
  }

  private linkText(): string {
    const text = this.renderer.strip(this.params[this.name] || this.getContent(true));
    return this.name === "email" ? `mailto:${text}` : text;
  }
}

export default LinkTag;
