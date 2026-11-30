<script lang="ts">
  // The app is built for the Zeekr 7X, so it shows one picture: a white 7X Performance.
  import car7x from '../assets/zeekr-7x.webp';
</script>

<div class="hero">
  <img src={car7x} width="960" height="392" alt="White Zeekr 7X Performance" />
</div>

<style>
  .hero { position: relative; overflow: hidden; width: 100%; aspect-ratio: 2.45; }
  img { display: block; width: 100%; height: auto; filter: drop-shadow(0 10px 10px rgb(0 0 0 / 22%)); }
</style>
