<script lang="ts">
  // App mark: the silver Z, the same image as the installed app icon.
  // Keep ?v= the same as in index.html, manifest.webmanifest and sw.js.
  let { size = 36 }: { size?: number } = $props();
</script>

<img class="logo" src="/icons/icon-192.png?v=2" width={size} height={size} alt="" aria-hidden="true" />

<style>
  /* The corner radius stays small so it does not cut into the silver frame. */
  .logo { display: block; flex: none; border-radius: 12%; }
</style>
