import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, expect, test, vi } from "vitest";

import FeedbackResponderDialog from "./FeedbackResponderDialog";

vi.mock("react", () => ({}));
vi.mock("react-bootstrap", () => ({}));
vi.mock("react-markdown", () => ({ default: vi.fn() }));
vi.mock("react-redux", () => ({ connect: () => (component: unknown) => component }));
vi.mock("react-i18next", () => ({ withTranslation: () => (component: unknown) => component }));
vi.mock("bluebird", () => ({ default: Promise }));
vi.mock("@nexusmods/vortex-api", async () => ({
  ComponentEx: class {
    state: unknown;
    nextState: unknown;
    constructor(public props: unknown) {}
    initState(state: unknown) {
      this.state = this.nextState = state;
    }
  },
  fs: { writeFileAsync: (await import("node:fs/promises")).writeFile },
}));

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "nyastra-response-"));
  roots.push(root);
  const original = path.join(root, "original.State");
  await writeFile(original, "keep");
  const issue = { number: 7 };
  const props = {
    issues: {},
    outstandingIssues: [{ issue, lastDevComment: { created_at: "2026-10-01" } }],
    onOpen: vi.fn(),
    onShowError: vi.fn(),
    onDismissNotification: vi.fn(),
    onShowActivity: vi.fn(),
    onSetOustandingIssues: vi.fn(),
  };
  const dialog = new (FeedbackResponderDialog as any)(props);
  dialog.state.feedbackMessage = "keep the entire response";
  dialog.state.currentIssue = issue;
  dialog.systemInfo = () => "fixture";
  const emit = vi.fn();
  dialog.context = {
    api: {
      events: { emit },
      sendNotification: vi.fn(),
      store: { getState: () => ({ session: { test: true } }) },
    },
  };
  dialog.addFeedbackFile({
    filename: "original.State",
    filePath: original,
    type: "State",
    size: 4,
  });
  dialog.attachState("session", "snapshot");
  await vi.waitFor(() => expect(dialog.state.feedbackFiles.snapshot).toBeDefined());
  const snapshot = dialog.state.feedbackFiles.snapshot.filePath;
  return { dialog, props, original, snapshot, emit };
}

test.each(["ProcessCanceled", "UserCanceled", "Error"])(
  "keeps a draft on %s and releases only the removed snapshot",
  async (name) => {
    const { dialog, props, original, snapshot, emit } = await fixture();
    try {
      dialog.doSubmitFeedback();
      emit.mock.calls[0].at(-1)(Object.assign(new Error("not sent"), { name }));
      expect(props.onOpen).not.toHaveBeenCalled();
      expect(props.onDismissNotification).toHaveBeenCalledWith("submit-feedback-response");
      expect(dialog.state.sending).toBe(false);
      expect(dialog.state.feedbackMessage).toBe("keep the entire response");
      expect(Object.keys(dialog.state.feedbackFiles)).toEqual(["original.State", "snapshot"]);
      expect(existsSync(snapshot)).toBe(true);
      dialog.remove({ currentTarget: { id: "snapshot" } });
      await vi.waitFor(() => expect(existsSync(snapshot)).toBe(false));
      dialog.remove({ currentTarget: { id: "original.State" } });
      expect(await readFile(original, "utf8")).toBe("keep");
    } finally {
      dialog.componentWillUnmount();
      await rm(snapshot, { force: true });
    }
  },
);

test.each(["success", "unmount"])(
  "cleans owned copies on %s without deleting an original",
  async (event) => {
    const { dialog, original, snapshot, emit } = await fixture();
    try {
      if (event === "success") {
        dialog.doSubmitFeedback();
        emit.mock.calls[0].at(-1)(null);
        expect(dialog.state.feedbackMessage).toBe("");
      } else {
        dialog.componentWillUnmount();
      }
      await vi.waitFor(() => expect(existsSync(snapshot)).toBe(false));
      expect(await readFile(original, "utf8")).toBe("keep");
    } finally {
      await rm(snapshot, { force: true });
    }
  },
);
