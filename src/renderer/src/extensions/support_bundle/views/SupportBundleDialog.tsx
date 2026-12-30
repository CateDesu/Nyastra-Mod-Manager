import { mdiLoading, mdiOpenInNew } from "@mdi/js";
import { SUPPORT_URL } from "@vortex/shared";
import React from "react";
import { useTranslation } from "react-i18next";

import { Alert } from "@/ui/components/alert/Alert";
import { Button } from "@/ui/components/button/Button";
import { Icon } from "@/ui/components/icon/Icon";
import { Modal } from "@/ui/components/modal/Modal";
import { Typography } from "@/ui/components/typography/Typography";
import { TypographyLink } from "@/ui/components/typography/TypographyLink";

import { usePrepareSupportBundle } from "../hooks/usePrepareSupportBundle";

export interface ISupportBundleDialogProps {
  visible: boolean;
  onHide: () => void;
}

export const SupportBundleDialog = ({ visible, onHide }: ISupportBundleDialogProps) => {
  const { t } = useTranslation(["support_bundle", "common"]);
  const { state, open, retry } = usePrepareSupportBundle(visible);

  const secondaryLabel =
    state.status === "preparing" ? t("dialog::buttons::cancel") : t("dialog::buttons::close");

  return (
    <Modal isOpen={visible} size="lg" title={t("dialog::title")} onClose={onHide}>
      {state.status === "failed" ? (
        <Alert data-testid="support-bundle-error" severity="danger">
          {`${t("dialog::failed")} ${state.message}`}
        </Alert>
      ) : (
        <>
          <Typography appearance="moderate" as="p">
            {t("dialog::intro")}
          </Typography>

          <Typography appearance="moderate" as="p" className="mt-2">
            {t("dialog::sendTo")}
          </Typography>

          <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1">
            <TypographyLink
              brand="primary"
              data-testid="support-bundle-link-issues"
              rightIconPath={mdiOpenInNew}
              onClick={() => window.api.shell.openUrl(SUPPORT_URL)}
            >
              {t("dialog::links::issues")}
            </TypographyLink>
          </div>

          {state.status === "preparing" ? (
            <div className="mt-4 flex items-center gap-x-2" data-testid="support-bundle-status">
              <Icon className="animate-spin" path={mdiLoading} size="sm" />

              <Typography as="p" typographyType="body-sm">
                {state.percent === undefined
                  ? t("dialog::building")
                  : `${t("dialog::building")} ${state.percent}%`}
              </Typography>
            </div>
          ) : (
            <Typography as="p" className="mt-4" typographyType="body-sm">
              {t("dialog::archiveReady")}
            </Typography>
          )}
        </>
      )}

      <div className="mt-6 flex justify-end gap-2">
        <Button
          appearance="subdued"
          brand="neutral"
          data-testid="support-bundle-cancel"
          onClick={onHide}
        >
          {secondaryLabel}
        </Button>

        {state.status === "failed" ? (
          <Button data-testid="support-bundle-retry" onClick={retry}>
            {t("dialog::buttons::tryAgain")}
          </Button>
        ) : (
          <Button
            data-testid="support-bundle-open"
            disabled={state.status !== "ready"}
            onClick={open}
          >
            {t("dialog::buttons::open")}
          </Button>
        )}
      </div>
    </Modal>
  );
};
