// River page: camera time controls and scroll alignment with the reference list.
(function () {
  const cameraImage = document.getElementById('camera-image');
  if (!cameraImage) return;

  // ---- Camera + time controls ----
  // Capture index = how many captures back from the latest (0 = latest).
  const cameraTimestamp = document.getElementById('camera-timestamp');
  const cameraTimestampText = document.getElementById('camera-timestamp-text');
  const earlierCaptureButton = document.getElementById('earlier-capture-button');
  const laterCaptureButton = document.getElementById('later-capture-button');
  const timeStepButtons = Array.from(document.querySelectorAll('.time-step'));
  const latestTimestampLabel = cameraTimestampText.textContent;
  const oldestCaptureIndex = timeStepButtons.length - 1;
  let selectedCaptureIndex = 0;

  function findTimeStepButton(captureIndex) {
    return timeStepButtons.find(function (timeStepButton) {
      return Number(timeStepButton.dataset.captureIndex) === captureIndex;
    });
  }

  function updateTimeControls(captureIndex) {
    const selectedButton = findTimeStepButton(captureIndex);
    const isLatest = captureIndex === 0;

    // The timestamp sits beside the "Camera" label, not over the photo.
    cameraTimestampText.textContent = isLatest ? latestTimestampLabel : selectedButton.dataset.captureBadge;
    cameraTimestamp.classList.toggle('is-past', !isLatest);

    timeStepButtons.forEach(function (timeStepButton) {
      timeStepButton.setAttribute('aria-pressed', timeStepButton === selectedButton ? 'true' : 'false');
    });
    earlierCaptureButton.disabled = captureIndex === oldestCaptureIndex;
    laterCaptureButton.disabled = isLatest;
  }

  function showCapture(captureIndex) {
    selectedCaptureIndex = captureIndex;
    const selectedButton = findTimeStepButton(captureIndex);
    cameraImage.hidden = false;
    cameraImage.src = selectedButton.dataset.captureSrc;
    cameraImage.alt = 'Camera capture: ' + selectedButton.dataset.captureBadge;
    updateTimeControls(captureIndex);
  }

  timeStepButtons.forEach(function (timeStepButton) {
    timeStepButton.addEventListener('click', function () {
      showCapture(Number(timeStepButton.dataset.captureIndex));
    });
  });
  earlierCaptureButton.addEventListener('click', function () {
    showCapture(Math.min(oldestCaptureIndex, selectedCaptureIndex + 1));
  });
  laterCaptureButton.addEventListener('click', function () {
    showCapture(Math.max(0, selectedCaptureIndex - 1));
  });
  updateTimeControls(0);

  // ---- Scroll alignment (desktop only, rivers with references) ----
  // 1. The last reference is made as tall as the camera column, so the pinned camera
  //    releases exactly when the last reference's top meets the camera's top.
  // 2. A spacer after the row gives the page just enough scroll room to reach that point.
  const referenceList = document.getElementById('references');
  const endSpacer = document.getElementById('end-space');
  if (!referenceList || !endSpacer) return;

  const cameraColumn = document.getElementById('camera-column');
  const siteHeader = document.querySelector('.site-header');
  const desktopMediaQuery = window.matchMedia('(min-width: 821px)');
  const stickyGapPixels = 16; // matches --sticky-gap

  function alignReferencesWithCamera() {
    const lastReference = referenceList.lastElementChild;
    if (!lastReference) return;
    lastReference.style.minHeight = '';
    endSpacer.style.height = '0px';
    if (!desktopMediaQuery.matches) return;

    lastReference.style.minHeight = cameraColumn.offsetHeight + 'px';

    const stickyTop = siteHeader.offsetHeight + stickyGapPixels;
    const lastReferenceTop = lastReference.getBoundingClientRect().top + window.scrollY;
    const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
    const extraScrollNeeded = lastReferenceTop - stickyTop - maxScroll;
    endSpacer.style.height = Math.max(0, Math.ceil(extraScrollNeeded)) + 'px';
  }

  window.addEventListener('load', alignReferencesWithCamera);
  window.addEventListener('resize', alignReferencesWithCamera);
  desktopMediaQuery.addEventListener('change', alignReferencesWithCamera);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(alignReferencesWithCamera);
  alignReferencesWithCamera();
})();
