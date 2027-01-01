(() => {
  const controls = document.getElementById("mix-controls");
  const matching = document.getElementById("all-matching");
  const rack = document.getElementById("fei-tiles");
  // Keep the physical family order shown in the game and the public Fei guide.
  const faces = Array.from(rack.children);

  // The game preserves a mix when moving within 16–28. The smaller sets
  // each have their own default composition when entering them.
  let previousRange;
  function showMix() {
    const count = Number(controls.querySelector('input[type="radio"]:checked').value);
    const range = Math.min(count, 16);
    if (count === 4 || (previousRange !== undefined && previousRange !== range)) {
      matching.checked = count === 4;
    }
    matching.disabled = count === 4;
    previousRange = range;
    const families = matching.checked ? 1 : count / 4;
    const tiles = document.createDocumentFragment();
    for (let group = 0; group < count / 4; group++) {
      const set = document.createElement("span");
      const face = faces[matching.checked ? 0 : group];
      for (let copy = 0; copy < 4; copy++) {
        set.append(face.cloneNode());
      }
      tiles.append(set);
    }
    rack.replaceChildren(tiles);
    document.getElementById("mix-count").textContent = count + " Fei · " + (148 + count) + " tiles in play";
    const mix = families >= 3 ? "Four of each design, including Blank Fei." : "Four of each design.";
    let description = mix + " Five Different Fei needs at least five designs.";
    if (count === 4) {
      description = "Four Fei always match. Choose at least eight to mix designs.";
    } else if (families === 1) {
      description = "All matching Fei. The Five Different Fei award needs a mix of designs.";
    } else if (families >= 5) {
      description = mix + " You can add Five Different Fei to this game.";
    }
    document.getElementById("mix-rule").textContent = description;
  }

  controls.addEventListener("change", showMix);
  showMix();
  controls.hidden = false;

  // Back can restore input values after pageshow without a change event.
  window.addEventListener("pageshow", () => {
    setTimeout(() => {
      previousRange = undefined;
      showMix();
    }, 0);
  });

  // A shared link should reveal the chosen rule even when the section starts collapsed.
  function revealRule() {
    // During a fresh page load the fragment is available before CSS :target is set.
    const target = document.getElementById(location.hash.slice(1));
    if (target?.matches(".setup details")) target.open = true;
  }

  window.addEventListener("hashchange", revealRule);
  revealRule();
})();
