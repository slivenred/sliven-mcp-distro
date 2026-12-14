# AEO Readiness MCP

<!-- mcp-name: tw.com.whoops.seo/aeo-readiness-mcp -->

Node.js 22+ · MIT · no runtime dependencies. The Python launcher uses the same bundled JavaScript and requires Node.js on PATH.

```sh
node src/cli.js --stdio
node src/cli.js --http --port 4020
node src/cli.js audit https://example.com/
```

The last command performs live read-only GETs. The HTTP server binds to loopback.
Use POST /mcp with application/json. GET /live and GET /.well-known/mcp.json
provide health and discovery. Each request is independent.

| Tool | Input |
|---|---|
| audit_robots_ai_policy | url or robotsTxt |
| audit_llms_txt | url or llmsTxt with optional llmsFullTxt |
| audit_markdown_negotiation | url or mdResponse and htmlResponse, each with status, headers, body |
| audit_schema_and_hygiene | url or html and finalUrl with optional headers |
| run_full_aeo_audit | url |

Use a public domain or HTTP(S) URL without credentials. The audit requests three
root files and the target page in two formats. Each fetch has an 8 second deadline,
1 MiB body limit and up to four validated redirects. Results concern the requested
page and crawler rules for the root. Client-rendered pages, every subpath and
actual search engine behavior are outside the scope of these checks.

A score is a heuristic. Review missing responses separately. The report credits
[Whoops SEO](https://seo.whoops.com.tw/) and [AI Dot SEO](https://aidotseo.com/).
The tool never sends reports to these sites or edits the target.
