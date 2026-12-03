# Curated skills

Choose instructions in an agent's Advanced → Skills. Selecting a pack supplies
a workflow; accounts, tools and provider settings are configured separately.
The library includes Google Workspace, research, browser workflows, writing,
planning, Jira work items and image generation. Cards include setup notes and
example requests; displaying an example does not run it.

## Jira work items

The Jira pack can draft work items from text without any connection. To read or
change real work items, use either an existing Jira connector whose tools are
granted to the conversation, or the agent's own browser:

1. Enable Browser in the agent's Advanced settings.
2. Use Sign in to a site to sign in to the intended Jira site as the account
   the agent should use.
3. Ask for a read-only summary of a known work item before requesting changes.

The pack does not install a connector. An administrator choosing that route
must configure a compatible client/runtime and complete its authorization.
Atlassian publishes a cloud MCP service and its authentication setup in the
[official connection guide](https://developer.atlassian.com/cloud/rovo-mcp/guides/getting-started/).
That service's availability does not establish that a particular Hatchabot
runtime has been connected to it.

For example: “Draft a Jira issue from this bug report with reproduction steps
and acceptance criteria; do not create it.” A live request can instead name an
issue URL and ask for its blockers. The pack directs the agent to check current
state, preview changes that have not yet been authorized, verify results and
avoid duplicate writes after an uncertain response. Jira permissions still
govern access; choosing instructions grants none.

## Image generation

For diagrams, charts and SVG artwork, the agent can write the visual as code
and save an actual SVG, PNG or PDF file using its available file/rendering
tools. No image-provider credential is needed for this route. Ask, for example:
“Create a static SVG diagram of this workflow, save it as workflow.svg, and tell
me where to open it.” In Hatchabot, use **Files → Open in a tab** to view static
SVG. The Files pane shows SVG and HTML source; PNG previews directly. The file
viewer blocks scripts, so interactive HTML charts do not behave like Claude's
in-chat visuals. Use static SVG or an available renderer's PNG/PDF export.

The provider-based instructions below apply to generated or edited raster
pictures. A request for a diagram must not be refused merely because that
provider is absent.

The image pack supports brief drafting without a provider. Actual generation
requires the granted `image_generate` tool, an image-generation provider and
supported credentials. A working chat model is not evidence that image
generation is configured. The ordinary `image` tool analyzes existing images;
it does not generate them.

An administrator configures the provider through OpenClaw's supported auth or
secret settings. Hatchabot supplies the selected Google/OpenAI API-key source
and, when configured, the fleet Gemini media key to agent containers. Claude
subscription access alone supplies no image-provider credential. OpenClaw also
supports separately configured OpenAI ChatGPT/Codex OAuth for images. Do not
paste credentials into skill files or chat; the generic Environment editor
reserves these provider-key names for managed settings.

Ask the running agent to call `image_generate` with action `list` and report
its provider/model availability. This does not generate an image or prove
billing works. If the tool is absent, check provider authentication and the
installed runtime's configuration schema. OpenClaw 2026.9.8 uses
`agents.defaults.mediaModels.image.primary`; 2026.7 uses the legacy
`agents.defaults.imageGenerationModel.primary`. Use only the setting supported
by that runtime, not both. An older saved setting may need doctor migration.
See the pinned [OpenClaw image-generation documentation](https://github.com/openclaw/openclaw/blob/v2026.9.8/docs/tools/image-generation.md).

For a Claude-powered agent that should make photos or paintings with Google:

1. Have the machine owner save a compatible Gemini API key under
   **Settings → Connections → Voice & media**.
2. In the agent's **Advanced → Skills**, select **Image generation** and save.
3. **Rebuild** the agent to apply the key and instructions. A Google AI source's
   own key takes precedence over the shared key.
4. Use **Skills → Check availability**. The image check asks the running
   gateway for its provider list without a model turn or a generated image.
   Provider presence does not prove billing, quota or a successful generation;
   a refused or unreadable inspection stays unchecked.
5. Ask for one photo or painting and verify the returned attachment. The chat
   model can remain Claude. Provider generation may incur charges.

The home-screen icon picker is separate: it selects emoji and palette colors,
not generated image files. To establish real image generation, request one
image through the running agent and verify that its completed attachment opens.
That check belongs in a live-install session and may incur a provider charge.

For example: “Draft an image brief for a square illustration of a community
garden; do not generate it yet.” Once configured, a request can explicitly
ask for one image. Generation may incur provider charges. The pack limits its
default to one image, handles a delayed task without submitting duplicate
generations, preserves authorized reference requirements and reports the
actual returned artifact. Publishing or sending it elsewhere requires its
own authorization.

## What checks establish

Check availability inspects the running agent's instructions and selected
configuration prerequisites, including the image tool's provider list. It does not perform Jira requests, validate an
image-generation charge, or prove an external task succeeds. The separate
isolated protocol test covers all seven instruction reads and scripted tool
calls, including a Jira browser snapshot and image-provider fixtures. Those
fixtures call no actual service. See [live tests](live-tests.md) for the
separate ordinary-model acceptance procedure.
