import * as React from "react";

import { ComponentEx, connect, translate } from "../../../controls/ComponentEx";
import type { ButtonType } from "../../../controls/IconBar";
import ToolbarIcon from "../../../controls/ToolbarIcon";
import type { IState } from "../../../types/IState";
import { activeGameId } from "../../../util/selectors";
import { selectArchive } from "../../download_management/util/importArchives";

export interface IBaseProps {
  buttonType: ButtonType;
}

interface IConnectedProps {
  gameMode: string;
  copyOnIFF: boolean;
}

type IProps = IBaseProps & IConnectedProps;

class InstallButton extends ComponentEx<IProps, {}> {
  public render(): JSX.Element {
    const { t, buttonType } = this.props;

    return (
      <ToolbarIcon
        id="install-from-archive"
        icon="select-install"
        text={t("Install From File")}
        onClick={this.startInstallFile}
      />
    );
  }

  private startInstallFile = () => {
    const options: Electron.OpenDialogOptions = {
      properties: ["openFile"],
    };

    void selectArchive(this.context.api, options, this.props.copyOnIFF);
  };
}

function mapStateToProps(state: IState): IConnectedProps {
  const gameMode = activeGameId(state);
  return {
    gameMode,
    copyOnIFF: state.settings.downloads.copyOnIFF,
  };
}

export default translate(["common"])(
  connect(mapStateToProps)(InstallButton),
) as React.ComponentClass<IBaseProps>;
