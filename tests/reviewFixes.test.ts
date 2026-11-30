/**
 * Regression tests for the code-review fixes.
 *
 * Each block pins a behaviour that the review found broken (or untested) so a future edit
 * cannot silently re-introduce it: code-region protection in the markdown pipeline, URL-token
 * replacement that never corrupts a neighbouring link, image-target classification, balanced
 * parentheses in image targets, fenced-content title extraction, code-point-safe path truncation,
 * per-segment asset URL encoding, and deep credential masking in the logger.
 */
import { describe, expect, it, vi } from "vitest";
import {
    classifyImageTarget,
    collectImageRefs,
    extractTitle,
    replaceUrlToken,
    sanitize,
    transformOutsideCode,
} from "../src/core/markdown";
import { sanitizePathSegment } from "../src/core/importer";
import { assetUrl } from "../src/api/kernel";
import { createLogger } from "../src/core/logger";

const placeholder = (kind: string): string => `> [${kind}]`;

describe("markdown · code regions are never rewritten (review M1)", () => {
    it("transformOutsideCode leaves fenced and inline code verbatim", () => {
        const input = [
            "before {: id=\"a\"}",
            "```",
            "{: id=\"b\"}",
            "```",
            "after `{: id=\"c\"}` tail {: id=\"d\"}",
        ].join("\n");

        const output = transformOutsideCode(input, (text) => text.replace(/\{: id="[a-z]"\}/g, "STRIPPED"));

        expect(output).toContain("```\n{: id=\"b\"}\n```");
        expect(output).toContain("`{: id=\"c\"}`");
        expect(output).toContain("before STRIPPED");
        expect(output).toContain("tail STRIPPED");
    });

    it("sanitize keeps IAL-like and reference-like text inside a fence untouched", () => {
        const input = [
            "# Title",
            "",
            "```md",
            "{: id=\"keep-me\"}",
            "((20261125220000-abc1234 \"keep ref\"))",
            "```",
            "",
            "Real paragraph {: id=\"strip-me\"}",
        ].join("\n");

        const { markdown } = sanitize(input, { placeholder });

        expect(markdown).toContain("{: id=\"keep-me\"}");
        expect(markdown).toContain("((20261125220000-abc1234 \"keep ref\"))");
        expect(markdown).not.toContain("strip-me");
    });
});

describe("replaceUrlToken · substring and injection safety (review M2)", () => {
    it("does not rewrite a longer URL that merely starts with the token", () => {
        const input = "![a](assets/x.png) ![b](assets/x.png.bak)";

        const output = replaceUrlToken(input, "assets/x.png", "https://cdn/new.png");

        expect(output).toContain("![a](https://cdn/new.png)");
        expect(output).toContain("![b](assets/x.png.bak)");
    });

    it("treats the replacement literally ($ patterns are not expanded)", () => {
        const output = replaceUrlToken("![a](OLD)", "OLD", "$&$`$'");

        expect(output).toBe("![a]($&$`$')");
    });
});

describe("classifyImageTarget · external schemes are never local (review L)", () => {
    it("treats a protocol-relative URL as remote, resolved against https", () => {
        const ref = classifyImageTarget("//cdn.example/x.png");

        expect(ref.kind).toBe("remote");
        expect(ref.sourceUrl).toBe("https://cdn.example/x.png");
    });

    it("treats ftp:// (any non-http scheme) as remote", () => {
        expect(classifyImageTarget("ftp://host/x.png").kind).toBe("remote");
    });

    it("still classifies a relative asset path as local", () => {
        const ref = classifyImageTarget("assets/x.png");

        expect(ref.kind).toBe("local");
        expect(ref.assetPath).toBe("assets/x.png");
    });
});

describe("collectImageRefs · balanced parentheses in the target (review L)", () => {
    it("captures a target containing a balanced paren group", () => {
        const refs = collectImageRefs("![shot](assets/foo(1).png)");

        expect(refs).toHaveLength(1);
        expect(refs[0].ref).toBe("assets/foo(1).png");
    });
});

describe("extractTitle · a fenced heading is not the document title (review L)", () => {
    it("skips a heading that only appears inside a code fence", () => {
        const input = ["```", "# fake title", "```", "", "# Real Title"].join("\n");

        expect(extractTitle(input)).toBe("Real Title");
    });
});

describe("sanitizePathSegment · code-point-safe truncation (review L)", () => {
    it("truncates by code point, never splitting a surrogate pair", () => {
        const input = "😀".repeat(130);

        const output = sanitizePathSegment(input);

        expect(Array.from(output).length).toBeLessThanOrEqual(120);
        // No lone surrogates: re-encoding round-trips cleanly.
        expect(output).toBe(Array.from(output).join(""));
        expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(output)).toBe(false);
    });
});

describe("assetUrl · per-segment encoding (review L)", () => {
    it.each([
        ["assets/a#b.png", "/assets/a%23b.png"],
        ["assets/a?b.png", "/assets/a%3Fb.png"],
        ["/assets/sub/x.png", "/assets/sub/x.png"],
        ["assets/图 片.png", "/assets/%E5%9B%BE%20%E7%89%87.png"],
    ])("encodes %s into %s", (input, expected) => {
        expect(assetUrl(input)).toBe(expected);
    });
});

describe("logger · deep credential masking (review L)", () => {
    it("masks a cookie inside an object rest argument, not only top-level strings", () => {
        const spy = vi.spyOn(console, "info").mockImplementation(() => undefined);
        try {
            createLogger("ui").info("request", { Cookie: "sessionid_ss=supersecret123" });

            const loggedObject = spy.mock.calls[0][1] as { Cookie: string };
            expect(loggedObject.Cookie).toBe("sessionid_ss=***");
        } finally {
            spy.mockRestore();
        }
    });
});
