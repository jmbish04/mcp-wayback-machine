/**
 * Strip Wayback Machine playback artefacts and page boilerplate from
 * archived HTML.
 *
 * Archived pages arrive with three kinds of noise:
 * 1. Wayback playback injection: bundle-playback.js, wombat.js, ruffle,
 *    banner-styles.css, the `__wm.*` init script, the `#wm-ipp-base`
 *    toolbar, and trailing "FILE ARCHIVED ON" / "playback timings" comments.
 * 2. Rewritten URLs: every link is prefixed with
 *    `https://web.archive.org/web/<timestamp><modifier>/`.
 * 3. Ordinary page boilerplate: scripts, styles, navigation, footers,
 *    cookie banners, forms, hidden elements.
 *
 * Runs on node-html-parser so it behaves identically in Node tests and in
 * the Cloudflare Worker (no DOM, no HTMLRewriter).
 */

import { HTMLElement, NodeType, parse } from "node-html-parser";

/** Elements whose content is never readable text. */
const NON_CONTENT_TAGS = new Set([
    "script",
    "style",
    "noscript",
    "template",
    "iframe",
    "object",
    "embed",
    "svg",
    "canvas",
    "link",
    "meta",
    "head",
    "button",
    "input",
    "select",
    "textarea",
    "form",
]);

/** Structural boilerplate removed unless the caller keeps it. */
const BOILERPLATE_TAGS = new Set(["nav", "footer", "aside"]);

/** Ancestors inside which a <header> is part of the content (article title). */
const CONTENT_CONTAINERS = new Set(["article", "main"]);

/**
 * Lower-case tag name. The document root's rawTagName is null at runtime
 * even though node-html-parser types it as string, so accept null here.
 */
export function tagOf(el: { rawTagName: string | null }): string {
    return el.rawTagName === null ? "" : el.rawTagName.toLowerCase();
}

function insideContent(el: HTMLElement): boolean {
    for (
        let parent = el.parentNode;
        parent !== null;
        parent = parent.parentNode
    ) {
        if (CONTENT_CONTAINERS.has(tagOf(parent))) return true;
    }
    return false;
}

const BOILERPLATE_ROLES = new Set([
    "navigation",
    "banner",
    "contentinfo",
    "complementary",
    "search",
    "dialog",
    "alertdialog",
]);

/**
 * id/class fragments that mark the Wayback toolbar or common page chrome.
 * Matched as whole tokens or hyphen-delimited parts, never as substrings of
 * unrelated words, so `id="navigate-docs"` content is not lost.
 */
const WAYBACK_ID_PATTERN =
    /^(?:wm-ipp(?:-[\w-]+)?|wm-btns|donato|playback|wm-toolbar)$/i;
/**
 * A class or id token is chrome when it starts or ends with one of these
 * words (`cookie-banner`, `site-navbar`, `share`), never when the word is
 * buried mid-token (`vector-feature-main-menu-pinned`).
 */
const BOILERPLATE_WORDS =
    "cookie|consent|gdpr|newsletter|subscribe|share|sharing|social|breadcrumbs?|sidebar|navbar|menu|advert|ads?|promo|popup|modal|skip-link|navbox|catlinks|printfooter|mw-navigation|mw-jump-link|mw-editsection|related-posts|comments?";
const BOILERPLATE_TOKEN = new RegExp(
    `^(?:${BOILERPLATE_WORDS})(?:$|[-_])|[-_](?:${BOILERPLATE_WORDS})$`,
    "i"
);

/** Never classify these as chrome by class name. */
const STRUCTURAL_TAGS = new Set(["html", "body", "main", "article"]);

function hasBoilerplateToken(value: string): boolean {
    return value
        .split(/\s+/)
        .some((token) => token !== "" && BOILERPLATE_TOKEN.test(token));
}

/** Matches the Wayback rewrite prefix on an absolute or root-relative URL. */
const WAYBACK_PREFIX =
    /^(?:https?:)?(?:\/\/web\.archive\.org)?\/web\/\d{1,14}(?:[a-z]{2}_)?\/(.+)$/i;

/** Remove the Wayback rewrite prefix, returning the original URL. */
export function unwrapWaybackUrl(url: string): string {
    const match = WAYBACK_PREFIX.exec(url.trim());
    if (match?.[1] === undefined) {
        return url;
    }
    const original = match[1];
    // Wayback sometimes collapses "https://" into "https:/".
    return original.replace(/^(https?:)\/(?!\/)/i, "$1//");
}

function isWaybackAsset(el: HTMLElement): boolean {
    const src = el.getAttribute("src") ?? el.getAttribute("href") ?? "";
    if (/web-static\.archive\.org|\/_static\/(?:js|css)\//i.test(src)) {
        return true;
    }
    if (el.rawTagName.toLowerCase() === "script") {
        const body = el.rawText;
        return /__wm\.|RufflePlayer|wombat/i.test(body);
    }
    return false;
}

function isHidden(el: HTMLElement): boolean {
    if (el.hasAttribute("hidden")) return true;
    if (el.getAttribute("aria-hidden") === "true") return true;
    const style = el.getAttribute("style") ?? "";
    return /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style);
}

function isBoilerplate(el: HTMLElement): boolean {
    const tag = el.rawTagName.toLowerCase();
    if (BOILERPLATE_TAGS.has(tag)) return true;
    // A page-level <header> is site chrome; one inside <article> holds the title.
    if (tag === "header" && !insideContent(el)) return true;
    const role = el.getAttribute("role")?.toLowerCase();
    if (role !== undefined && BOILERPLATE_ROLES.has(role)) return true;
    if (STRUCTURAL_TAGS.has(tag)) return false;
    return (
        hasBoilerplateToken(el.getAttribute("id") ?? "") ||
        hasBoilerplateToken(el.getAttribute("class") ?? "")
    );
}

export interface CleanOptions {
    /**
     * Keep nav/header/footer/aside and chrome-like class names.
     * Wayback artefacts, scripts and styles are always removed.
     */
    keepBoilerplate?: boolean;
}

export interface CleanStats {
    /** Wayback-injected nodes removed (scripts, toolbar, comments). */
    waybackNodesRemoved: number;
    /** Non-content and boilerplate nodes removed. */
    boilerplateNodesRemoved: number;
    /** Links and image sources rewritten back to their original URL. */
    urlsUnwrapped: number;
}

export interface CleanResult {
    root: HTMLElement;
    title: string | undefined;
    stats: CleanStats;
}

/**
 * Parse and clean archived HTML. Returns the cleaned tree so callers can
 * apply a CSS selector or convert it to Markdown without re-parsing.
 */
export function cleanArchivedHtml(
    html: string,
    options: CleanOptions = {}
): CleanResult {
    const root = parse(html, {
        comment: true,
        blockTextElements: {
            script: true,
            style: true,
            noscript: true,
            pre: true,
        },
    });
    const rawTitle = root.querySelector("title")?.text.trim();
    const title = rawTitle === "" ? undefined : rawTitle;
    const stats: CleanStats = {
        waybackNodesRemoved: 0,
        boilerplateNodesRemoved: 0,
        urlsUnwrapped: 0,
    };

    const walk = (node: HTMLElement): void => {
        for (const child of [...node.childNodes]) {
            if (child.nodeType === NodeType.COMMENT_NODE) {
                if (
                    /FILE ARCHIVED ON|playback timings|WAYBACK/i.test(
                        child.rawText
                    )
                ) {
                    stats.waybackNodesRemoved++;
                }
                child.remove();
                continue;
            }
            if (!(child instanceof HTMLElement)) {
                if (/^\s*<!doctype/i.test(child.rawText)) child.remove();
                continue;
            }
            const tag = child.rawTagName.toLowerCase();
            const id = child.getAttribute("id") ?? "";
            if (isWaybackAsset(child) || WAYBACK_ID_PATTERN.test(id)) {
                stats.waybackNodesRemoved++;
                child.remove();
                continue;
            }
            if (NON_CONTENT_TAGS.has(tag) || isHidden(child)) {
                stats.boilerplateNodesRemoved++;
                child.remove();
                continue;
            }
            if (options.keepBoilerplate !== true && isBoilerplate(child)) {
                stats.boilerplateNodesRemoved++;
                child.remove();
                continue;
            }
            for (const attr of ["href", "src"]) {
                const value = child.getAttribute(attr);
                if (value !== undefined) {
                    const unwrapped = unwrapWaybackUrl(value);
                    if (unwrapped !== value) {
                        child.setAttribute(attr, unwrapped);
                        stats.urlsUnwrapped++;
                    }
                }
            }
            walk(child);
        }
    };
    walk(root);

    return { root, title, stats };
}
