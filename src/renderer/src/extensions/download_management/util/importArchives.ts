import type { IExtensionApi } from "../../../types/IExtensionContext";
import { activeProfile } from "../../profile_management/selectors";

export function importArchives(
  api: IExtensionApi,
  paths: string[],
  install = true,
  profile = activeProfile(api.getState()),
) {
  api.events.emit(
    "import-downloads",
    paths,
    (ids: string[]) => {
      if (install)
        for (const id of ids)
          api.events.emit("start-install-download", id, { profileId: profile?.id });
    },
    false,
    profile?.gameId,
  );
}

export function selectArchive(
  api: IExtensionApi,
  options: Electron.OpenDialogOptions,
  copy: boolean,
) {
  const profile = activeProfile(api.getState());
  return api.selectFile(options).then((file) => {
    if (file === undefined) return;
    if (copy) importArchives(api, [file], true, profile);
    else api.events.emit("start-install", file, undefined, profile?.id);
  });
}
