// DESIGN §17, unsafe model output in the UI: no raw HTML, https links
// only, no images (remote or data:). Rendered to static HTML in Node. The
// hostile inputs are the ones the starter's Streamdown settings let
// through (Milestone 3 step 8 baseline): a remote image rendered as <img>
// plus a <link rel="preload">, raw <a> and <details>, http and mailto links.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SafeMarkdown } from "../src/ui/safe-markdown";

const render = (text: string) =>
  renderToStaticMarkup(createElement(SafeMarkdown, { text }));

describe("SafeMarkdown", () => {
  // Raw HTML comes out as escaped text (&lt;img …&gt;), which is inert; the
  // patterns look for real tags and attributes, which have literal < and ".
  const LINK = /href="|<button/i;
  it.each([
    ["a script", "<script>alert(1)</script>", /<script/i],
    [
      "an img with onerror",
      '<img src="x" onerror="alert(1)">',
      /<img|<link|\son[a-z]+="/i
    ],
    ["a raw HTML link", '<a href="https://evil.example/x">raw link</a>', LINK],
    ["an iframe", '<iframe src="https://evil.example"></iframe>', /<iframe/i],
    [
      "raw details",
      "<details><summary>s</summary>hidden</details>",
      /<details|<summary/i
    ],
    ["a javascript: link", "[click](javascript:alert(1))", LINK],
    ["an http link", "[insecure](http://insecure.example/)", LINK],
    ["a mailto link", "[mail](mailto:a@b.example)", LINK],
    ["a relative link", "[rel](/api/v1/settings)", LINK],
    [
      "a remote image",
      "![pixel](https://evil.example/p.png?leak=secret)",
      /<img|<link|evil\.example/i
    ],
    [
      "a data: image",
      "![d](data:image/png;base64,iVBORw0KGgo=)",
      /<img|data:image/i
    ],
    [
      "an image inside a link",
      "[![p](https://evil.example/p.png)](https://example.com/)",
      /<img|evil\.example/i
    ]
  ])("%s is inert", (_label, input, forbidden) => {
    expect(render(input)).not.toMatch(forbidden);
  });

  it("raw HTML is shown as text", () => {
    expect(render('<img src="x" onerror="alert(1)">')).toContain("&lt;img");
  });

  it("an https link is kept (behind Streamdown's link check)", () => {
    const html = render("[docs](https://developers.cloudflare.com/)");
    expect(html).toMatch(/<button[^>]*>docs<\/button>/);
  });

  it("a bare https URL becomes a link", () => {
    expect(render("see https://example.com/page")).toMatch(
      /<button[^>]*>https:\/\/example\.com\/page<\/button>/
    );
  });

  it("ordinary markdown still renders", () => {
    const html = render("**CNAME_ELSEWHERE** is decisive.\n\n- one\n- two");
    expect(html).toContain("CNAME_ELSEWHERE");
    expect(html).toMatch(/<li[^>]*>one<\/li>/);
  });

  it("text that looks like HTML is shown as text, not parsed", () => {
    expect(render("a <b>not bold</b> c")).not.toMatch(/<b>/);
  });
});
