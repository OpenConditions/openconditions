import CloseIcon from "@mui/icons-material/Close";
import ThumbDownOffAltIcon from "@mui/icons-material/ThumbDownOffAlt";
import ThumbUpOffAltIcon from "@mui/icons-material/ThumbUpOffAlt";
import Box from "@mui/material/Box";
import IconButton from "@mui/material/IconButton";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import {
  localizedTextFor,
  useLocale,
  useNavIncidents,
  useNavigationActive,
  useNavigationProgress,
  useTranslations,
} from "@openmapx/web-sdk";
import { memo, useCallback, useMemo, useState } from "react";
import { selectCrowdApproach } from "./approach.js";
import { useVote } from "./useCrowdReports.js";

/**
 * One-tap confirm/negate prompt shown while navigating when the driver nears an
 * active crowd-sourced report ahead on the route. Reuses the host's shared nav
 * incident resource (`useNavIncidents`, from `@openmapx/web-sdk`) — a crowd
 * report is just a situation of `crowd` origin flowing through the same
 * road-conditions pipeline — rather than a parallel proximity detector.
 */
export function CrowdApproachPrompt() {
  const t = useTranslations();
  const locale = useLocale();
  const navigating = useNavigationActive();
  const progress = useNavigationProgress();
  const alongMeters = progress?.alongMeters ?? 0;
  const speedMps = progress?.speedMps ?? 0;
  const { incidents } = useNavIncidents();
  const { mutate, isPending } = useVote();
  // Track every dismissed/voted id in a Set so a report that becomes "nearest"
  // again after another is passed stays suppressed (not just the last one).
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());

  const nearest = useMemo(
    () => selectCrowdApproach(incidents, alongMeters, speedMps, [...dismissed]),
    [incidents, alongMeters, speedMps, dismissed],
  );

  const respond = useCallback(
    (id: string, action: PromptAction) => {
      if (action !== "dismiss") mutate({ subject: { class: "situation", id }, action });
      setDismissed((prev) => new Set(prev).add(id));
    },
    [mutate],
  );

  if (!navigating || !nearest) return null;

  return (
    <ApproachCard
      reportId={nearest.id}
      headline={localizedTextFor(nearest.headline, locale) || t("approachStillThere")}
      prompt={t("approachPrompt")}
      confirmLabel={t("confirm")}
      negateLabel={t("negate")}
      dismissLabel={t("dismiss")}
      isPending={isPending}
      onAction={respond}
    />
  );
}

type PromptAction = "confirm" | "negate" | "dismiss";

interface ApproachCardProps {
  reportId: string;
  headline: string;
  prompt: string;
  confirmLabel: string;
  negateLabel: string;
  dismissLabel: string;
  isPending: boolean;
  onAction: (id: string, action: PromptAction) => void;
}

// Progress and refreshed incident objects can change without changing the displayed report.
const ApproachCard = memo(function ApproachCard({
  reportId,
  headline,
  prompt,
  confirmLabel,
  negateLabel,
  dismissLabel,
  isPending,
  onAction,
}: ApproachCardProps) {
  return (
    <Paper
      elevation={4}
      sx={{
        position: "absolute",
        top: "calc(12px + var(--omx-safe-top))",
        left: "50%",
        transform: "translateX(-50%)",
        px: 2,
        py: 1,
        borderRadius: 3,
        zIndex: 20,
        maxWidth: 360,
      }}
    >
      <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography variant="body2" noWrap>
            {headline}
          </Typography>
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {prompt}
          </Typography>
        </Box>
        <IconButton
          size="small"
          onClick={() => onAction(reportId, "confirm")}
          aria-label={confirmLabel}
          disabled={isPending}
        >
          <ThumbUpOffAltIcon fontSize="small" color="success" />
        </IconButton>
        <IconButton
          size="small"
          onClick={() => onAction(reportId, "negate")}
          aria-label={negateLabel}
          disabled={isPending}
        >
          <ThumbDownOffAltIcon fontSize="small" color="error" />
        </IconButton>
        <IconButton
          size="small"
          onClick={() => onAction(reportId, "dismiss")}
          aria-label={dismissLabel}
        >
          <CloseIcon fontSize="small" />
        </IconButton>
      </Stack>
    </Paper>
  );
});
