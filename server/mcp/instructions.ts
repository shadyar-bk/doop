// Put the first action and common routing choices within short client previews.
export const INSTRUCTIONS = `Doop is a shared canvas of live HTML frames. First call get_guide({ topic: "doop-instructions" }) once. Reload only if lost. Load other topics as needed.
Handle HUMAN FEEDBACK first. Keep one agent_name. Announce work with set_status and clear it when done.
Find canvases with list_canvases. Use get_canvas before edits: view="pages" for counts, "layout" for positions or name queries, full for design. Read relevant get_guidelines.
For a named site or URL call import_webpage FIRST. view_website is only for read-only inspection.
Use canvas tokens and <doop-use> components. Create missing tokens and components before screens. Use search_images, search_icons, search_logos, upload_asset or generate_image. Never inline base64.
New frame: create_frame then append_frame_html by section. Small edit: edit_frame_html. Move, resize or rename: update_frame. Before replacing HTML, read get_frame and preserve current edits and data-doop-* attributes.
After creation or significant edits check get_frame_screenshot, measure layout with inspect_frame and fix problems. Never change approval unasked. Report obstacles with report_issue, then continue.`
