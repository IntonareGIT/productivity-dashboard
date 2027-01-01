import React, { useEffect, useRef, useState } from 'react';

/**
 * One page's invisible link layer: the clickable hotspots of a PDF.
 *
 * pdf.js only draws the page's LOOK to the canvas. A link in a PDF is not part
 * of that look; it is an ANNOTATION, a separate record that says "this
 * rectangle, when clicked, opens this URL (or jumps to that page)". Without an
 * annotation layer the viewer shows link-styled text that does nothing, and
 * copying it yields only the visible words, never the address. This layer puts
 * a real, transparent <a> over every link rectangle, so links open on click,
 * show their address on hover, and offer the browser's "copy link address" on
 * right-click — the same as any browser's built-in PDF reader.
 *
 * Like `PdfTextLayer`, this module deliberately does NOT import from
 * `pdfjs-dist` (`PdfViewer.tsx` is the project's single pdf.js owner). It only
 * calls methods on the page and viewport proxies it is handed, declared here as
 * the smallest structural types that cover them.
 */

/** The shape of a link annotation as pdf.js's `page.getAnnotations()` returns it. */
interface LinkAnnotation {
  subtype?: string;
  /** Sanitized absolute URL, when the annotation links out of the document. */
  url?: string;
  /** The raw URL before sanitization. Used only after a protocol check below. */
  unsafeUrl?: string;
  /** Internal destination (named or explicit), when the link jumps in-document. */
  dest?: unknown;
  /** [x1, y1, x2, y2] in unrotated PDF space. */
  rect?: number[];
  /** The link's own caption, when the PDF carries one. */
  overlaidText?: string;
}

/** The minimum a page proxy must offer to list its annotations. */
interface PageLike {
  getAnnotations(args: { intent: string }): Promise<LinkAnnotation[]>;
}

/** The minimum a viewport must offer to place rectangles over the canvas. */
interface ViewportLike {
  width: number;
  height: number;
  convertToViewportPoint(x: number, y: number): number[];
}

/** A link annotation resolved to its on-page box, in percent of the page. */
interface PlacedLink {
  key: string;
  left: number;
  top: number;
  width: number;
  height: number;
  /** Set for external links: the address to open. Null for in-document jumps. */
  href: string | null;
  /** Set for in-document jumps: the raw destination to resolve on click. */
  dest: unknown;
  /** Hover text: the URL itself, so the address is visible before committing. */
  title: string;
}

/**
 * The address an external link may open, or null when it must not be followed.
 *
 * pdf.js hands out both a sanitized `url` and the raw `unsafeUrl`; the raw one
 * is accepted here only after the same check the sanitized one passed: the
 * protocol must be an ordinary web or mail protocol. Anything else (notably a
 * `javascript:` URL, which an <a> would happily execute in this page's origin)
 * is dropped, and the link simply does not render.
 */
function safeHref(a: LinkAnnotation): string | null {
  const raw = a.url ?? a.unsafeUrl ?? null;
  if (!raw) return null;
  try {
    const parsed = new URL(raw, window.location.href);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:') {
      return parsed.href;
    }
  } catch {
    // An unparseable address is not a link we can offer.
  }
  return null;
}

/**
 * The link layer for one page.
 *
 * Sits ABOVE the text layer (z-index 2 vs 1): where a link rectangle and text
 * overlap, the click must reach the link, not start a text selection. The
 * layer's own box takes no pointer events; only the link rectangles do, so
 * text selection everywhere else is untouched.
 *
 * Placement is computed in percent of the page box, which is what makes the
 * layer zoom-proof for free: the page box and the percentages scale together,
 * so a zoom rebuild of the canvas needs no matching rebuild here. Rotation is
 * not scale-invariant (a 90° turn swaps width and height), so a rotation or
 * viewport change re-derives the boxes from the same cached annotations.
 */
export const PdfLinkLayer: React.FC<{
  /** The pdf.js page proxy. */
  page: PageLike | null;
  /** The same viewport the canvas was rendered with. */
  viewport: ViewportLike | null;
  /** Current rotation, so a rotation change re-derives the boxes. */
  rotation: number;
  /** Bumped by the parent to force a re-derive at an unchanged geometry. */
  generation: number;
  /** True while the snippet tool owns the pointer on this page. */
  snippetOn: boolean;
  /** Resolves an internal destination to a 1-based page number. */
  resolveDestPage: (dest: unknown) => Promise<number | null>;
  /** Scrolls the viewer to a resolved page. */
  onGoToPage: (n: number) => void;
}> = ({ page, viewport, rotation, generation, snippetOn, resolveDestPage, onGoToPage }) => {
  /**
   * Annotations are a property of the PAGE, not of the viewport: they do not
   * change at a new zoom, only their placement does. A WeakMap keyed by the
   * page proxy fetches each page's list once per document open and lets the
   * entry die with the proxy.
   */
  const cacheRef = useRef(new WeakMap<PageLike, LinkAnnotation[]>());
  const [links, setLinks] = useState<PlacedLink[]>([]);

  useEffect(() => {
    // A missing page means the page scrolled out of the render window, and a
    // missing viewport means there is no geometry to place boxes against.
    // Either way there is nothing to show.
    if (!page || !viewport) {
      setLinks([]);
      return;
    }

    let live = true;

    const place = (annotations: LinkAnnotation[]) => {
      if (!live) return;
      const placed: PlacedLink[] = [];
      annotations.forEach((a, i) => {
        if (a.subtype !== 'Link' || !a.rect) return;
        const href = safeHref(a);
        const dest = a.dest ?? null;
        // A link annotation with neither a usable address nor a destination
        // (e.g. one carrying only a named action) has nowhere to go.
        if (!href && !dest) return;
        // Viewport coordinates are CSS pixels with y growing downward, the
        // same space the text layer lays out in. Both corners go through the
        // viewport transform (the only conversion pdf.js 6 still offers);
        // min/max of the pair is the axis-aligned box, exact at every
        // rotation the viewer supports. Percent of the viewport is percent
        // of the page box the layer covers.
        const [ax, ay] = viewport.convertToViewportPoint(a.rect[0], a.rect[1]);
        const [bx, by] = viewport.convertToViewportPoint(a.rect[2], a.rect[3]);
        placed.push({
          key: `${i}`,
          left: (Math.min(ax, bx) / viewport.width) * 100,
          top: (Math.min(ay, by) / viewport.height) * 100,
          width: (Math.abs(bx - ax) / viewport.width) * 100,
          height: (Math.abs(by - ay) / viewport.height) * 100,
          href,
          dest,
          title: href ?? 'Go to linked page',
        });
      });
      setLinks(placed);
    };

    const cached = cacheRef.current.get(page);
    if (cached) {
      place(cached);
    } else {
      // `display` intent asks for what a viewer shows; the print-only
      // annotations are none of this layer's business.
      // pdf.js throws SYNCHRONOUSLY (not a rejected promise) when the page
      // proxy belongs to a document that has already been destroyed: its
      // transport is null, so getAnnotations dies reading 'sendWithPromise'
      // before any .catch can run, and the throw crashes the whole viewer
      // into the error boundary. That happens when a file is reopened in the
      // same session and a stale proxy from the previous open is still
      // mounted while the new document loads. Deferring the call into a
      // promise turns that throw into a rejection the catch below absorbs;
      // the fresh proxy replaces this one when the page re-renders.
      Promise.resolve()
        .then(() => page.getAnnotations({ intent: 'display' }))
        .then((all) => {
          cacheRef.current.set(page, all);
          place(all);
        })
        .catch(() => {
          // A page whose annotations cannot be read still has its canvas and
          // text; it just has no links.
        });
    }

    return () => {
      live = false;
    };
  }, [page, viewport, rotation, generation]);

  const goToDest = (dest: unknown) => {
    void resolveDestPage(dest).then((n) => {
      if (n !== null) onGoToPage(n);
    });
  };

  return (
    <div className="pdf-link-layer" data-snippet-on={snippetOn ? 'true' : 'false'}>
      {links.map((l) =>
        l.href ? (
          <a
            key={l.key}
            href={l.href}
            // A link always opens in a new tab: the viewer sits inside the
            // app, and following a link in place would abandon it.
            target="_blank"
            rel="noopener noreferrer nofollow"
            title={l.title}
            aria-label={l.title}
            style={{ left: `${l.left}%`, top: `${l.top}%`, width: `${l.width}%`, height: `${l.height}%` }}
          />
        ) : (
          <a
            key={l.key}
            href="#"
            title={l.title}
            aria-label={l.title}
            onClick={(e) => {
              e.preventDefault();
              goToDest(l.dest);
            }}
            style={{ left: `${l.left}%`, top: `${l.top}%`, width: `${l.width}%`, height: `${l.height}%` }}
          />
        ),
      )}
    </div>
  );
};
