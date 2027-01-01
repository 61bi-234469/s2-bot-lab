/* What the page says of the experimental network bot before and after it plays: the download, and how the speed of the device
   counts. Texts and the question whether this is a phone; nothing here starts a download or sends anything. */
import { downloadSize } from "./nn-analysis.mjs";

/** The network bot's files in this build (scripts/build-pages.mjs); null on a host or in a build without them. */
export const NETWORK_ASSETS = globalThis.__CC2_NN_ASSETS__ ?? null;
/** More than this share of the answered look-aheads cut by time is said after a match. */
export const TIME_CUT_SHARE = 0.1;

/* The size is that of both backends, as on the analysis's own line: which one a browser can use is known only once the
   worker has started. */
export const matchNotice = ({ bytes }) =>
  `Nold Nlear：初回に${downloadSize(bytes)} をダウンロードします。遅い端末では先読みが時間で打ち切られ、調べる局面が減ります（強さへの影響は未確認）`;
export const downloadQuestion = ({ bytes }) =>
  `${downloadSize(bytes)} をダウンロードします。モバイルデータ通信では通信量にご注意ください。`;

/** Said after a match: the share of its look-aheads that the time ended, or "" when that is TIME_CUT_SHARE or less. `records`
 *  are the match's round records (match-report.mjs). A look-ahead that was taken back has no answer and is not counted. */
export function timeCutNotice(records) {
  let cuts = 0, moves = 0;
  for (const { sides } of records) {
    for (const { execution } of Object.values(sides)) {
      cuts += execution?.network?.timeCuts ?? 0;
      moves += execution?.network?.moves ?? 0;
    }
  }
  return moves > 0 && cuts / moves > TIME_CUT_SHARE
    ? `この端末では、先読みの ${Math.round(100 * cuts / moves)}% が時間で打ち切られました` : "";
}

/** Whether this is a phone, for what the page shows and for nothing else: as the browser says, else by a device name in the
 *  User-Agent, else by a touch screen of a phone's width. */
export function isPhone({ navigator = globalThis.navigator, matchMedia = globalThis.matchMedia } = {}) {
  if (typeof navigator.userAgentData?.mobile === "boolean") return navigator.userAgentData.mobile;
  return /iPhone|iPod|Android.*Mobile|Windows Phone/u.test(navigator.userAgent ?? "")
    || matchMedia("(pointer: coarse) and (max-width: 720px)").matches;
}
