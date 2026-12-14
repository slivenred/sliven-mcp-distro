# Downscale MCP

A Node.js 22+ stdio bridge for the Downscale Streamable HTTP service.
The bridge uses built-in Node modules. No image processing runs on this machine.

## Connect

Run from this directory, or supply the absolute path to your MCP host.

```sh
node "$PWD/src/cli.js" --stdio
```

After publication the equivalent npm command is `npx -y @downscale/mcp-client@1.0.0 --stdio`.
For clients with native HTTP support use the URL directly. The local CLI's
credit gate applies only to calls routed through the CLI.

| Lane | URL | Access |
| --- | --- | --- |
| Free | `https://mcp.downscale.net/mcp` | Anonymous |
| Studio Cloud Pro | `https://mcp.downscale.net/v2/studio` | Bearer token, credits required for processing |

Free image preparation includes declared resizing, compression and conversion
capabilities. Check actual tool names and input schemas with `tools/list`. The
bridge forwards the anonymous service's tool catalog except the two Studio tools.
Send public assets only with permission.

For Studio discovery, have your MCP host inject `DOWNSCALE_STUDIO_TOKEN` from
a secret store and run `node "$PWD/src/cli.js" --studio`. To permit a paid job,
first confirm expected cost and asset with the user. Add `--allow-paid` for that
session and close it when done. This switch authorizes both Studio tools for
the session. No retries or purchases occur automatically.

| Paid tool | Declared model and license |
| --- | --- |
| `upscale_image_8k` | Kandinsky ImageSR 2.0 (MIT) |
| `upscale_video_4k` | RelayVSR 4× (Apache-2.0) or Kandinsky VSR 2.0 (MIT) |

## Credits and attribution

[Downscale](https://downscale.net/) is the merchant website.
The proposed [Polar](https://polar.sh/) packs are **$4.99 / 50 Credits** and
**$14.99 / 200 Credits** in USD. Confirm the price on the merchant's checkout
before purchasing. The supplied distribution brief included no direct Polar
checkout links. The links here open the merchant and payment provider homepages.

[Optional Sliven referral](https://downscale.net/?ref=sliven) is a proposed tracking
link. Sliven may receive a referral fee if Downscale recognizes it. The bridge
never adds referral data to requests.

## Distribution and verification

`server.json` describes both lanes and the npm bridge. The plugin, Cursor, Claude
and Smithery defaults connect anonymously. See [the channel map](../../distribution/channels.json)
in the source checkout. Run `node --test` here for offline tests. Tool names, prices,
license labels and endpoint URLs are declarations for distribution. No live
service, checkout, marketplace listing or publisher identity has been verified.

The local bridge is MIT-licensed. Model weights and hosted services are separate.
