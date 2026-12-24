import { type FC, useLayoutEffect } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useIsChatPath } from "hooks/useIsChatPath";
import { ReactComponent as CloseIcon } from "./assets/close.svg";
import { BackButtonStyled } from "./styled";
import { handleNavigationClick, trackNavigation } from "./utils";

export const MicroTop1Navigation: FC = () => {
  const { t } = useTranslation();
  const { isChatPath, isWebview } = useIsChatPath();

  useLayoutEffect(() => {
    if (isWebview) return trackNavigation();
    return undefined;
  }, [isWebview]);

  if (!isWebview || isChatPath) return null;

  return createPortal(
    <BackButtonStyled
      type="button"
      aria-label={t("Назад")}
      title={t("Назад")}
      data-testid="micro-top1-navigation-back"
      onClick={handleNavigationClick}
    >
      <CloseIcon aria-hidden />
    </BackButtonStyled>,
    document.body,
  );
};
