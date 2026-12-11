// Rivers page: each region heading toggles its river list. All regions start collapsed.
(function () {
  const regionToggleButtons = document.querySelectorAll('.region-toggle');

  regionToggleButtons.forEach(function (regionToggleButton) {
    const riverList = document.getElementById(regionToggleButton.getAttribute('aria-controls'));

    regionToggleButton.addEventListener('click', function () {
      const isOpening = regionToggleButton.getAttribute('aria-expanded') !== 'true';
      regionToggleButton.setAttribute('aria-expanded', String(isOpening));
      riverList.hidden = !isOpening;
    });
  });
})();
