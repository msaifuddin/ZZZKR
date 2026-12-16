<script lang="ts">
  import { app } from '../lib/store.svelte';
  import { vehicleFinish } from '../lib/seven';
  const v = $derived(app.data?.vehicle);
  const finish = $derived(vehicleFinish(v?.artwork_colour, v?.colour));
</script>

<div class="hero">
  <img src={finish.src} alt={'Zeekr 7X in '+finish.name}/>
</div>

<style>
  .hero { overflow: hidden; width: 100%; aspect-ratio: 2.18; }
  img { width: 100%; height: 100%; object-fit:cover; transform:scale(1.14); }
</style>
