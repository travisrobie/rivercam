// Shared behavior for every page: expose the real header height as --header-height
// so the pinned camera (desktop) sits just beneath the sticky header.
(function () {
  const siteHeader = document.querySelector('.site-header');

  function updateHeaderHeightVariable() {
    if (!siteHeader) return;
    document.documentElement.style.setProperty('--header-height', siteHeader.offsetHeight + 'px');
  }

  updateHeaderHeightVariable();
  window.addEventListener('resize', updateHeaderHeightVariable);
  window.addEventListener('load', updateHeaderHeightVariable);
})();
