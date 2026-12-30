import { fireEvent, render, screen } from "@testing-library/react";
import * as React from "react";
import { Provider } from "react-redux";
import { expect, it, vi } from "vitest";

import { setAssociatedWithNXMURLs } from "../actions/settings";
import Settings from "./Settings";

vi.mock("../../../actions", () => ({ addNotification: (notification: unknown) => notification }));
vi.mock("../../../controls/Icon", () => ({ default: () => null }));
vi.mock("../../../controls/More", () => ({ default: () => null }));
vi.mock("../../../controls/TooltipControls", () => ({ Button: () => null }));

it.runIf(process.platform === "linux")(
  "lets Linux users turn off automatic NXM registration",
  () => {
    const dispatch = vi.fn();
    const state = { settings: { nexus: { associateNXM: undefined } } };
    const store = { getState: () => state, dispatch, subscribe: () => () => {} };
    const { container } = render(
      <Provider store={store as never}>
        <Settings />
      </Provider>,
    );
    expect(screen.getByText(/desktop settings/)).toBeInTheDocument();
    fireEvent.click(container.querySelector(".toggle-on")!);
    expect(dispatch).toHaveBeenCalledWith(setAssociatedWithNXMURLs(false));
    expect(JSON.stringify(dispatch.mock.calls)).toContain("current desktop handler stays active");
  },
);
