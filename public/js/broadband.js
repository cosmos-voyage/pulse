const STANDARD_TIERS = [20, 50, 100, 200, 300, 500, 1000, 2000];

function formatTierName(tier) {
  return tier === 1000 ? "千兆" : `${tier}M`;
}

/**
 * 将实测下行速率（Mbps）换算为直观的宽带档位描述。
 * @param {number | null | undefined} downloadMbps
 * @returns {{ matchedTier: number | null, label: string, shortLabel: string, mbPerSec: string } | null}
 */
export function estimateBroadbandTier(downloadMbps) {
  if (typeof downloadMbps !== "number" || !Number.isFinite(downloadMbps) || downloadMbps <= 0) {
    return null;
  }

  const mbPerSec = (downloadMbps / 8).toFixed(downloadMbps >= 80 ? 1 : 2);

  if (downloadMbps < 17) {
    const valText = downloadMbps < 10 ? downloadMbps.toFixed(1) : String(Math.round(downloadMbps));
    return {
      matchedTier: null,
      label: `相当于约 ${valText} 兆宽带`,
      shortLabel: `约 ${valText}M 宽带`,
      mbPerSec,
    };
  }

  for (let i = STANDARD_TIERS.length - 1; i >= 0; i -= 1) {
    const tier = STANDARD_TIERS[i];
    if (downloadMbps >= tier * 0.85 && downloadMbps <= tier * 1.2) {
      return {
        matchedTier: tier,
        label: tier === 1000 ? "相当于 1000 兆（千兆）宽带" : `相当于 ${tier} 兆宽带`,
        shortLabel: tier === 1000 ? "相当于千兆宽带" : `相当于 ${tier}M 宽带`,
        mbPerSec,
      };
    }
  }

  if (downloadMbps > 2400) {
    const rounded = Math.round(downloadMbps);
    return {
      matchedTier: null,
      label: `相当于约 ${rounded} 兆宽带（超千兆链路）`,
      shortLabel: `约 ${rounded}M 宽带`,
      mbPerSec,
    };
  }

  let lowerTier = STANDARD_TIERS[0];
  let upperTier = STANDARD_TIERS[STANDARD_TIERS.length - 1];
  for (let i = 0; i < STANDARD_TIERS.length - 1; i += 1) {
    if (downloadMbps > STANDARD_TIERS[i] && downloadMbps < STANDARD_TIERS[i + 1]) {
      lowerTier = STANDARD_TIERS[i];
      upperTier = STANDARD_TIERS[i + 1];
      break;
    }
  }

  const rounded = Math.round(downloadMbps);
  return {
    matchedTier: null,
    label: `相当于约 ${rounded} 兆宽带（${formatTierName(lowerTier)}~${formatTierName(upperTier)}档）`,
    shortLabel: `约 ${rounded}M 宽带`,
    mbPerSec,
  };
}
