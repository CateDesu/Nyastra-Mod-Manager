import { parseWebUrl } from "@vortex/shared";
import * as React from "react";
import { useDispatch } from "react-redux";

import FlexLayout from "../../../controls/FlexLayout";
import FormInput from "../../../controls/FormInput";
import { IconButton } from "../../../controls/TooltipControls";
import type { TFunction } from "../../../util/i18n";
import { setModAttribute } from "../actions/mods";
import type { IMod } from "../types/IMod";

export interface IURLInputProps {
  t: TFunction;
  gameId: string;
  mod: IMod;
}

function URLInput(props: IURLInputProps) {
  const { t, gameId, mod } = props;

  const dispatch = useDispatch();

  const updateURL = React.useCallback(
    (newUrl: string) => {
      dispatch(setModAttribute(gameId, mod.id, "url", newUrl));
    },
    [gameId, mod],
  );

  const href = parseWebUrl(mod.attributes?.url)?.href;
  const openSite = React.useCallback(() => {
    if (href) window.api.shell.openUrl(href);
  }, [href]);

  return (
    <FlexLayout type="row">
      <FormInput style={{ flex: "1 1 0" }} value={mod.attributes?.url} onChange={updateURL} />
      <IconButton
        icon="open-in-browser"
        disabled={!href}
        tooltip={t("Open website in your browser")}
        onClick={openSite}
      />
    </FlexLayout>
  );
}

export default URLInput;
