/**
 * /scalar and /swagger: API reference pages bound to the live /openapi.json
 * (contracts.md section 2, rule 5).
 *
 * Each page loads a pinned CDN build with a Subresource Integrity hash, so
 * a changed asset fails to load instead of running. Hashes were computed
 * from the pinned files on 2026-12-01; bump version and hash together.
 */

import { OPENAPI_PATH, SCALAR_PATH, SWAGGER_PATH, type App } from "./kit.ts";

export const SCALAR_ASSET = {
    src: "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.86.1/dist/browser/standalone.js",
    integrity:
        "sha384-v1p/+OBXCeOjkLrNN8uhg7ZOlv9i0cnHZzvLyo2n6tk/P+xsqdL3Lqj89PT3V1Ly",
};

export const SWAGGER_ASSETS = {
    script: {
        src: "https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.36.0/swagger-ui-bundle.js",
        integrity:
            "sha384-fUpRgC19yPykTqzdrUbdAg8NTiu16NEKf9U12J+IJWCg8/1mEI8f2+PEIz60Wyd+",
    },
    css: {
        href: "https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.36.0/swagger-ui.css",
        integrity:
            "sha384-z/AtSaOHGn5MJ5auAHXUypohywlIWLBZo1jeGmhdpVIbCnFhxAH92cwdV41oyINc",
    },
};

const HEAD = `<meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" href="/favicon.ico" sizes="32x32">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">`;

export function scalarPage(): string {
    return `<!doctype html>
<html lang="en">
<head>
  ${HEAD}
  <title>Wayback Machine MCP API reference</title>
</head>
<body>
  <script id="api-reference" data-url="${OPENAPI_PATH}"></script>
  <script src="${SCALAR_ASSET.src}" integrity="${SCALAR_ASSET.integrity}" crossorigin="anonymous"></script>
</body>
</html>`;
}

export function swaggerPage(): string {
    return `<!doctype html>
<html lang="en">
<head>
  ${HEAD}
  <title>Wayback Machine MCP API (Swagger UI)</title>
  <link rel="stylesheet" href="${SWAGGER_ASSETS.css.href}" integrity="${SWAGGER_ASSETS.css.integrity}" crossorigin="anonymous">
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="${SWAGGER_ASSETS.script.src}" integrity="${SWAGGER_ASSETS.script.integrity}" crossorigin="anonymous"></script>
  <script>
    window.ui = SwaggerUIBundle({ url: "${OPENAPI_PATH}", dom_id: "#swagger-ui", persistAuthorization: false });
  </script>
</body>
</html>`;
}

const PAGE_HEADERS = {
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
};

export function registerDocsUi(app: App): void {
    app.get(SCALAR_PATH, (c) => c.html(scalarPage(), 200, PAGE_HEADERS));
    app.get(SWAGGER_PATH, (c) => c.html(swaggerPage(), 200, PAGE_HEADERS));
}
