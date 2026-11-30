<script lang="ts">
  // App mark: a white Z on black. Same drawing as public/icons/icon.svg.
  let { size = 36 }: { size?: number } = $props();
</script>

<svg class="logo" width={size} height={size} viewBox="0 0 512 512" aria-hidden="true">
  <rect width="512" height="512" rx="112" fill="#000" />
  <path d="M152 158H360L152 354H360" fill="none" stroke="#fff" stroke-width="40" stroke-linejoin="miter" stroke-miterlimit="10" />
</svg>

<style>
  .logo { display: block; flex: none; border-radius: 22%; box-shadow: inset 0 0 0 1px rgb(255 255 255 / 12%); }
</style>
