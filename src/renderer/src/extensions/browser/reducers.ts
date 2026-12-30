import type { IReducerSpec } from "../../types/IExtensionContext";
import { merge } from "../../util/storeHelper";
import * as actions from "./actions";

/**
 * reducer for changes to ephemeral session state
 */
export const sessionReducer: IReducerSpec = {
  reducers: {
    [actions.showURL as any]: (state, payload) => {
      const { url, instructions, subscriber, skippable } = payload;
      return merge(state, [], { url, instructions, subscriber, skippable });
    },
    [actions.closeBrowser as any]: () => ({ ...sessionReducer.defaults }),
  },
  defaults: {
    url: undefined,
    instructions: undefined,
    subscriber: undefined,
    skippable: undefined,
  },
};
