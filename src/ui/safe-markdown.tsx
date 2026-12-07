// DESIGN §17: model output is rendered as sanitized markdown with no raw
// HTML, https links only and no images. Streamdown's defaults are looser
// (Milestone 3 step 8 baseline): it parses raw HTML (rehype-raw), and its
// link and image filter (rehype-harden) allows every prefix and protocol,
// so a remote image rendered as <img> with a preload <link>: the browser
// would fetch a URL the model chose, which can carry data out.
//
// Here: raw HTML is dropped (skipHtml, and no rehype-raw); every URL that
// is not absolute https is removed (urlTransform, and harden's own lists);
// images are removed whatever their URL. Streamdown's link check (a
// confirmation before opening a link) stays on. No code highlighter or
// diagram plugins.
import {
  defaultRehypePlugins,
  Streamdown,
  type StreamdownProps,
  type UrlTransform
} from "streamdown";

type Pluggable = NonNullable<StreamdownProps["rehypePlugins"]>[number];

const httpsOnly: UrlTransform = (url) => {
  try {
    return new URL(url).protocol === "https:" ? url : null;
  } catch {
    // Relative and malformed URLs.
    return null;
  }
};

// harden is Streamdown's own plugin; only its options change. Taken from
// the defaults so no new dependency is needed.
const [harden] = defaultRehypePlugins.harden as [Pluggable, unknown];

const REHYPE: Pluggable[] = [
  defaultRehypePlugins.sanitize,
  [
    harden,
    // Prefix lists would need a defaultOrigin, which turns a relative URL
    // into an absolute https one that then passes; httpsOnly does the
    // prefix check instead, after this.
    {
      allowedLinkPrefixes: ["*"],
      allowedImagePrefixes: ["*"],
      allowedProtocols: ["https"],
      allowDataImages: false
    }
  ] as Pluggable
];

const NO_ELEMENTS = ["img", "picture", "source", "video", "audio", "iframe"];

export function SafeMarkdown({
  text,
  className,
  isAnimating = false
}: {
  text: string;
  className?: string;
  isAnimating?: boolean;
}) {
  return (
    <Streamdown
      className={className}
      rehypePlugins={REHYPE}
      skipHtml
      urlTransform={httpsOnly}
      disallowedElements={NO_ELEMENTS}
      controls={false}
      isAnimating={isAnimating}
    >
      {text}
    </Streamdown>
  );
}
