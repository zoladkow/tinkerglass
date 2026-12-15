<script lang="ts">
  // Asked at connect, after the handshake and before ADB is enabled over DUML, when the device
  // reports another platform than this build targets.
  import { app } from "#web/app.svelte.ts";
  import Icon from "./Icon.svelte";
  const q = $derived(app.deviceQuestion!);
</script>

<div class="scrim" role="presentation">
  <div class="card dialog" role="alertdialog" aria-labelledby="dev-title" aria-describedby="dev-body" aria-modal="true">
    <span class="ico"><Icon name="alert" size={28} /></span>
    <h2 id="dev-title">This device identifies as {q.id.reported}</h2>
    <div id="dev-body" class="stack tight">
      <p>
        tinkerglass is built for platform <strong>{q.id.expected}</strong> (the Goggles 3). Enabling developer access on another
        model is untested, and it may not work or may misbehave.
      </p>
      <p><strong>The safe choice:</strong> stop here and check that you picked the right device.</p>
      <p class="small muted">Only the device's identity has been read so far; nothing has been changed.</p>
    </div>
    <div class="row">
      <button class="primary" onclick={() => app.answerDevice(false)}>Stop here</button>
      <button class="danger" onclick={() => app.answerDevice(true)}>Continue anyway</button>
    </div>
  </div>
</div>

<style>
  .scrim { position: fixed; inset: 0; background: color-mix(in srgb, var(--bg) 60%, rgb(0 0 0 / 0.35)); backdrop-filter: blur(3px); display: grid; padding: 16px; z-index: 20; overflow-y: auto; }
  .dialog { margin: auto; max-width: 560px; box-shadow: var(--shadow-lg); border-top: 5px solid var(--warn); padding: 26px; }
  .tight { gap: 8px; }
  .ico { display: inline-grid; place-items: center; width: 52px; height: 52px; border-radius: 14px; background: var(--warn-soft); color: var(--warn); }
</style>
