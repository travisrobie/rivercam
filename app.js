// ***

require('dotenv').config();

// Twing 5 relies on util.isNullOrUndefined / util.isNumber, which Node 23+ removed. Restore them before loading Twing.
const nodeUtil = require('util');
if(typeof nodeUtil.isNullOrUndefined !== 'function'){
  nodeUtil.isNullOrUndefined = function(value){ return value === null || value === undefined; };
}
if(typeof nodeUtil.isNumber !== 'function'){
  nodeUtil.isNumber = function(value){ return typeof value === 'number'; };
}

const express = require('express');
const app     = express();
const port    = process.env.NODE_PORT || 3000;
const environment = process.env.NODE_ENV || 'development';
const fs      = require('fs');

const path = require('path');
const url = require('url');
var util = require('util');

var cron = require('node-cron');
const fetch = require('node-fetch');

// Base URL of the camera vendor API, e.g. https://api.example.com/v1 (set in .env)
const CAMERA_API_BASE_URL = (process.env.CAMERA_API_BASE_URL || '').replace(/\/+$/, '');

const PUBLIC_DIR = './public/images/gauges';

// Each fetch downloads into STAGING_DIR; when the run finishes, updated reach folders are swapped into PUBLIC_DIR
const STAGING_DIR = './staging/gauges';

// Last good capture info per reach (+ downloaded capture dates), saved after each run and loaded on startup
const CAPTURE_STATE_FILE = './data/capture-state.json';

// "record" mode saves raw camera API photo responses (and copies of the images) here;
// development mode replays the responses, simulate mode serves both through a fake camera API
const FIXTURES_DIR = './fixtures/camera-api';
const FIXTURE_IMAGES_DIR = './fixtures/images';
const isRecordingFixtures = environment === 'record';

// Simulate: the real fetch → stage → swap pipeline, run against fixtures instead of the network
const isSimulating = environment === 'simulate';
const simulatedFailingCameraIds = new Set((process.env.SIMULATE_FAILING_CAMERAS || '')
  .split(',').map(function(cameraId){ return cameraId.trim(); }).filter(Boolean));
const isSimulatingUnchangedCaptures = process.env.SIMULATE_UNCHANGED === '1';
let simulatedRunNumber = 0;

// Development: pages hold a /dev-reload connection and reload when the server restarts (npm run dev)
const isDevelopment = environment === 'development';

const {TwingEnvironment, TwingLoaderFilesystem} = require('twing');
let loader  = new TwingLoaderFilesystem('./templates');
let twing   = new TwingEnvironment(loader);

app.use(express.static(process.cwd() + '/public'));

let imageUpdateTime = getCurrentTime();

let cameraStatus = {};

let users = require( "./users.json");
let gauges = require( "./gauges.json");

// Fetched capture info, kept apart from gauges.json so the hourly reload can't wipe it.
// Keyed "state/reach": {interval, lastCapture, captureDates, imageVersion}
let captureStateByReach = {};

// Newest capture date already downloaded per camera id; an unchanged date means the live images are current
let downloadedCaptureDateByCamera = {};

// LOG TO debug.log IN PRODUCTION
if(environment == "production"){
  var log_file = fs.createWriteStream(__dirname + '/debug.log', {flags : 'a+'});
  var log_stdout = process.stdout;
  console.log = function(d) { //
    log_file.write(util.format(d) + '\n');
    log_stdout.write(util.format(d) + '\n');
  };
}

console.log(`APPLICATION START TIME: ${getCurrentTime()}`);


// FUNCTIONS ************************************************************************************************************ //


function refreshGaugeObjects(){
  delete require.cache[require.resolve('./users.json')];
  delete require.cache[require.resolve('./gauges.json')];
  users = require( "./users.json");
  gauges = require( "./gauges.json");
}




// Every outbound request (login, photo list, image download) runs one at a time,
// with a base delay plus random jitter before each, so traffic doesn't look like a burst from a bot.
const REQUEST_DELAY_MS = isSimulating ? 100 : 2000;
const REQUEST_JITTER_MS = isSimulating ? 0 : 1500;


// All camera API traffic (logins, photo lists, image downloads) goes through here,
// so simulate mode can swap in the fake camera API below.
function cameraApiFetch(requestUrl, requestOptions){
  return isSimulating ? simulatedCameraApiFetch(requestUrl, requestOptions) : fetch(requestUrl, requestOptions);
}


// Fake camera API for simulate mode: answers from fixtures/camera-api and fixtures/images, never the network
async function simulatedCameraApiFetch(requestUrl, requestOptions){
  const requestPath = url.parse(requestUrl).pathname;

  if(requestPath.endsWith('/user/login')){
    return new fetch.Response(JSON.stringify({token: 'simulated-token'}), {status: 200});
  }

  if(requestPath.endsWith('/photo/all')){
    const cameraId = JSON.parse(requestOptions.body).camera[0];
    if(simulatedFailingCameraIds.has(cameraId)){
      return new fetch.Response('Simulated failure', {status: 500});
    }
    const fixturePath = `${FIXTURES_DIR}/${cameraId}.json`;
    if(!fs.existsSync(fixturePath)){
      return new fetch.Response(JSON.stringify({photos: []}), {status: 200});
    }
    const photoResponse = JSON.parse(fs.readFileSync(fixturePath, 'utf8')).response;

    // Unless testing the "no new capture" path, nudge upload dates each run so every camera looks new
    // and goes through download → stage → swap. originDate is untouched, so displayed times stay real.
    if(!isSimulatingUnchangedCaptures){
      (photoResponse.photos || []).forEach(function(photo){
        photo.date = new Date(new Date(photo.date).getTime() + simulatedRunNumber * 1000).toISOString();
      });
    }
    return new fetch.Response(JSON.stringify(photoResponse), {status: 200});
  }

  // Image download: served from the copy saved by record mode
  const isFromFailingCamera = Array.from(simulatedFailingCameraIds).some(function(cameraId){
    return requestPath.includes(`/${cameraId}/`);
  });
  const fixtureImagePath = `${FIXTURE_IMAGES_DIR}/${path.basename(requestPath)}`;
  if(isFromFailingCamera){
    return new fetch.Response('Simulated failure', {status: 500});
  }
  if(!fs.existsSync(fixtureImagePath)){
    return new fetch.Response('Not in fixtures - run npm run record', {status: 404});
  }
  return new fetch.Response(fs.createReadStream(fixtureImagePath), {status: 200});
}

function waitBeforeNextRequest(){
  const delayMs = REQUEST_DELAY_MS + Math.round(Math.random() * REQUEST_JITTER_MS);
  return new Promise(function(resolve){ setTimeout(resolve, delayMs); });
}

let isFetchInProgress = false;

// Kept across cron runs (users.json is reloaded each run, so tokens can't live on the user objects).
// Tokens are reused until the camera API rejects one; only then does that account log in again.
const sessionTokensByAccount = new Map();

async function ensureLoggedIn(user, shouldForceNewLogin){
  if(!shouldForceNewLogin && sessionTokensByAccount.has(user.identifier)){
    user.token = sessionTokensByAccount.get(user.identifier);
    return true;
  }
  const isLoggedIn = await tryLogin(user);
  if(isLoggedIn){
    sessionTokensByAccount.set(user.identifier, user.token);
  }else{
    sessionTokensByAccount.delete(user.identifier);
  }
  return isLoggedIn;
}

// Log in to each account and fetch its cameras, strictly in sequence.
// Nothing live changes during the run; results are staged, then committed together at the end.
async function fetchAllCameras(){
  if(isFetchInProgress){
    console.log('FETCH ALREADY IN PROGRESS - skipping this run');
    return;
  }
  if(!CAMERA_API_BASE_URL && !isSimulating){
    console.log('CAMERA_API_BASE_URL NOT SET - skipping this run (see .env_example)');
    return;
  }
  isFetchInProgress = true;
  const fetchStartedAt = Date.now();
  const pendingReachUpdates = [];
  simulatedRunNumber++;

  // Offline flags are set up front so freshly reloaded gauges never miss them mid-run
  users.forEach(function(user){
    if("offline" in user){ setGaugesOffline(user); }
  });

  try {
    resetStagingFolder();
    for(const user of users){
      if("offline" in user){ continue; }
      const isLoggedIn = await ensureLoggedIn(user, false);
      if(isLoggedIn){
        await fetchLatestPhotos(user, pendingReachUpdates);
      }
    }
  } catch (err) {
    console.log(`FETCH ERROR: ${err}`);
  } finally {
    commitReachUpdates(pendingReachUpdates);
    isFetchInProgress = false;
    console.log(`FETCH COMPLETE in ${Math.round((Date.now() - fetchStartedAt) / 1000)}s - ${pendingReachUpdates.length} reaches updated`);
  }
}




function setGaugesOffline(user){
  user.cameras.forEach(function(cam){
    console.log('set cam offline');
    gauges[cam.state_key].reaches[cam.reach_key].offline = user.offline;
  });
}


// Log in to the camera API, get bearer TOKEN. Resolves true on success.
async function tryLogin(user){
  await waitBeforeNextRequest();
  console.log('ATTEMPTING LOGIN FOR ' + user.identifier);

  try {
    const res = await cameraApiFetch(`${CAMERA_API_BASE_URL}/user/login`, {
      method: 'post',
      body: JSON.stringify({username: user.login, password: user.pass}),
      headers: {'Content-Type': 'application/json'}
    });
    if(!res.ok){
      throw `LOGIN FAILED (${res.status})`;
    }
    const json = await res.json();
    user.token = 'Bearer ' + json.token;
    console.log(`LOGIN SUCCESSFUL - ${user.identifier}`);
    return true;
  } catch (err) {
    console.log(`LOGIN ERROR - ${user.identifier}: ${err}`);
    return false;
  }
}


function setCameraStatus(user, cam){
  fetch(`${CAMERA_API_BASE_URL}/camera/${cam.id}`, {
      method: 'get',
      headers: {
          Authorization: user.token,
          'Content-Type': 'application/json'
      }
  }).then(function(res){
    if(res.ok){
      console.log('CAMERA DATA RECEIVED')
      return res.json();
    }else{
      setTimeout(function(){
        console.log(JSON.stringify(res.json()));
      }, 4000);
      throw "CAMERA NOT FOUND / TOKEN ERROR";
    }
  }).then(function(json){
    var interval = Number(json.config.timeLapse) / 3600;
    interval = interval.toFixed(2);
    cameraStatus[cam.id] = interval;
    console.log(`INTERVAL FOR ${gauges[cam.state_key].reaches[cam.reach_key].name}: ${interval} hrs`);
  }).catch(function(err){
    console.log(`CAM STATUS ERROR ${err}`);
  });
}


// Request a camera's latest photo list. Resolves to the JSON, or to null if the token was rejected.
async function requestCameraPhotoList(user, cam){
  await waitBeforeNextRequest();
  console.log(`Getting cam id # ${cam.id}`);

  const photoQuery = {
    camera: [cam.id],
    dateEnd: "2100-01-01T00:00:00.000Z",
    mediaTypes: [],
    species: [],
    limit: 3
  };

  const res = await cameraApiFetch(`${CAMERA_API_BASE_URL}/photo/all`, {
    method: 'post',
    body: JSON.stringify(photoQuery),
    headers: {
      Authorization: user.token,
      'Content-Type': 'application/json'
    }
  });
  if(res.status === 401 || res.status === 403){
    return null;
  }
  if(!res.ok){
    console.log(await res.text());
    throw `CAMERA NOT FOUND / TOKEN ERROR (${res.status})`;
  }
  return res.json();
}


// Use bearer token, fetch photos from the camera API, one camera at a time.
// Each successful camera adds an entry to pendingReachUpdates; images go to the staging folder.
async function fetchLatestPhotos(user, pendingReachUpdates){
  console.log('TRY FETCH PHOTOS FOR ' + user.identifier);

  for(const cam of user.cameras){
    try {
      let photoResponse = await requestCameraPhotoList(user, cam);

      // Saved token expired: log in again once, then retry this camera
      if(photoResponse === null){
        console.log(`TOKEN REJECTED - ${user.identifier}, logging in again`);
        const isLoggedIn = await ensureLoggedIn(user, true);
        if(!isLoggedIn){ return; }
        photoResponse = await requestCameraPhotoList(user, cam);
        if(photoResponse === null){
          throw 'TOKEN REJECTED AFTER NEW LOGIN';
        }
      }

      console.log(`PHOTOS FOR ${gauges[cam.state_key].reaches[cam.reach_key].name} FOUND`);

      if(isRecordingFixtures){
        savePhotoResponseFixture(cam, photoResponse);
      }

      const reachUpdate = {
        cam: cam,
        captureInfo: buildReachCaptureInfo(photoResponse),
        stagedImageFolder: null,
        newestCaptureDate: null
      };

      const photoArray = getDistinctPhotos(photoResponse);
      const liveImageFolder = `${PUBLIC_DIR}/${cam.state_key}/${cam.reach_key}`;
      const newestCaptureDate = photoArray.length > 0 ? photoArray[0].date : null;
      const hasCurrentImagesLive = newestCaptureDate !== null
        && downloadedCaptureDateByCamera[cam.id] === newestCaptureDate
        && fs.existsSync(liveImageFolder);

      if(hasCurrentImagesLive){
        console.log(`NO NEW CAPTURE - camera ${cam.id}, skipping image downloads`);
        pendingReachUpdates.push(reachUpdate);
        continue;
      }

      const stagedImageFolder = `${STAGING_DIR}/${cam.state_key}/${cam.reach_key}`;
      const didDownloadAll = await downloadPhotos(photoArray, stagedImageFolder);

      // A partial download keeps the previous images and info live; it's retried next run
      if(!didDownloadAll){
        console.log(`INCOMPLETE DOWNLOAD - camera ${cam.id}, keeping previous images`);
        continue;
      }
      reachUpdate.stagedImageFolder = photoArray.length > 0 ? stagedImageFolder : null;
      reachUpdate.newestCaptureDate = newestCaptureDate;
      pendingReachUpdates.push(reachUpdate);
    } catch (err) {
      console.log(`CAM PHOTOS ERROR - camera ${cam.id}: ${err}`);
    }
  }
}



// Interval, latest capture time and capture dates for a reach from a camera API photo response.
// Shared by the live fetch and the fixture replay so local testing runs the real code path.
function buildReachCaptureInfo(photoResponse){
  const distinctPhotos = getDistinctPhotos(photoResponse);
  const captureDates = distinctPhotos.map(getCaptureDate);
  return {
    captureDates: captureDates,
    interval: getUpdateIntervalHours(captureDates),
    lastCapture: distinctPhotos.length > 0 ? formatCaptureTime(distinctPhotos[0]) : null
  };
}


function getReachId(stateKey, reachKey){
  return `${stateKey}/${reachKey}`;
}

function getReachCaptureState(stateKey, reachKey){
  return captureStateByReach[getReachId(stateKey, reachKey)] || {};
}


// Start each run with an empty staging folder (clears leftovers from an interrupted run)
function resetStagingFolder(){
  fs.rmSync(STAGING_DIR, {recursive: true, force: true});
  fs.mkdirSync(STAGING_DIR, {recursive: true});
}


// Swap a reach's staged images into the live folder: live → .previous, staged → live, remove .previous
function swapInStagedImages(stagedImageFolder, liveImageFolder){
  const previousImageFolder = `${liveImageFolder}.previous`;
  fs.mkdirSync(path.dirname(liveImageFolder), {recursive: true});
  fs.rmSync(previousImageFolder, {recursive: true, force: true});
  if(fs.existsSync(liveImageFolder)){
    fs.renameSync(liveImageFolder, previousImageFolder);
  }
  fs.renameSync(stagedImageFolder, liveImageFolder);
  fs.rmSync(previousImageFolder, {recursive: true, force: true});
}


// End of a run: swap in staged images and apply capture info for every reach that updated, then save
function commitReachUpdates(pendingReachUpdates){
  if(pendingReachUpdates.length === 0){ return; }

  pendingReachUpdates.forEach(function(reachUpdate){
    const cam = reachUpdate.cam;
    const reachId = getReachId(cam.state_key, cam.reach_key);
    const previousCaptureState = captureStateByReach[reachId] || {};
    let imageVersion = previousCaptureState.imageVersion || Date.now();

    try {
      if(reachUpdate.stagedImageFolder){
        swapInStagedImages(reachUpdate.stagedImageFolder, `${PUBLIC_DIR}/${cam.state_key}/${cam.reach_key}`);
        imageVersion = Date.now();
        downloadedCaptureDateByCamera[cam.id] = reachUpdate.newestCaptureDate;
      }
      captureStateByReach[reachId] = Object.assign({}, reachUpdate.captureInfo, {imageVersion: imageVersion});
    } catch (err) {
      console.log(`COMMIT ERROR - ${reachId}: ${err}`);
    }
  });

  imageUpdateTime = getCurrentTime();
  saveCaptureState();
}


function saveCaptureState(){
  try {
    fs.mkdirSync(path.dirname(CAPTURE_STATE_FILE), {recursive: true});
    const savedState = {
      imageUpdateTime: imageUpdateTime,
      reaches: captureStateByReach,
      downloadedCaptureDates: downloadedCaptureDateByCamera
    };
    fs.writeFileSync(CAPTURE_STATE_FILE, JSON.stringify(savedState, null, 2));
  } catch (err) {
    console.log(`CAPTURE STATE SAVE ERROR: ${err}`);
  }
}


// Startup: restore the last good capture info so pages show it right away, before the first run finishes
// Returns true when a saved state with at least one reach was loaded
function loadCaptureState(){
  if(!fs.existsSync(CAPTURE_STATE_FILE)){
    console.log('NO SAVED CAPTURE STATE - pages show N/A until the first fetch finishes');
    return false;
  }
  try {
    const savedState = JSON.parse(fs.readFileSync(CAPTURE_STATE_FILE, 'utf8'));
    captureStateByReach = savedState.reaches || {};
    downloadedCaptureDateByCamera = savedState.downloadedCaptureDates || {};
    if(savedState.imageUpdateTime){ imageUpdateTime = savedState.imageUpdateTime; }
    console.log(`CAPTURE STATE LOADED - ${Object.keys(captureStateByReach).length} reaches`);
    return Object.keys(captureStateByReach).length > 0;
  } catch (err) {
    console.log(`CAPTURE STATE LOAD ERROR: ${err}`);
    return false;
  }
}


// When the camera took the photo. The API's `date` is when the upload arrived, which can be hours late
// if the camera missed a connection; `originDate` is the camera's own clock (matches the stamp on the photo).
function getCaptureDate(photo){
  return photo.originDate || photo.date;
}


// The API sometimes returns the same photo twice. Keep the newest NUMBER_OF_CAPTURES distinct photos,
// ordered by when they were taken rather than when they were uploaded.
function getDistinctPhotos(photoResponse){
  const seenPhotoIds = new Set();
  return (photoResponse.photos || [])
    .filter(function(photo){
      const photoKey = photo.id || photo.date;
      if(seenPhotoIds.has(photoKey)){ return false; }
      seenPhotoIds.add(photoKey);
      return true;
    })
    .sort(function(newerPhoto, olderPhoto){
      return new Date(getCaptureDate(olderPhoto)) - new Date(getCaptureDate(newerPhoto));
    })
    .slice(0, NUMBER_OF_CAPTURES);
}



// Save a raw camera API photo response so development mode can replay it without network calls
function savePhotoResponseFixture(cam, photoResponse){
  try {
    fs.mkdirSync(FIXTURES_DIR, {recursive: true});
    const fixture = {recordedAt: getCurrentTime(), response: photoResponse};
    fs.writeFileSync(`${FIXTURES_DIR}/${cam.id}.json`, JSON.stringify(fixture, null, 2));
    console.log(`FIXTURE SAVED - camera ${cam.id}`);
  } catch (err) {
    console.log(`FIXTURE SAVE ERROR - camera ${cam.id}: ${err}`);
  }
}



// Development: apply recorded camera API responses instead of fetching. Images come from public/images/gauges.
function replayPhotoResponseFixtures(){
  let replayedCount = 0;

  users.forEach(function(user){
    if("offline" in user){
      setGaugesOffline(user);
      return;
    }

    user.cameras.forEach(function(cam){
      const fixturePath = `${FIXTURES_DIR}/${cam.id}.json`;
      if(!fs.existsSync(fixturePath)){ return; }

      try {
        const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
        captureStateByReach[getReachId(cam.state_key, cam.reach_key)] = Object.assign(
          buildReachCaptureInfo(fixture.response),
          {imageVersion: ASSET_VERSION}
        );
        imageUpdateTime = fixture.recordedAt;
        replayedCount++;
      } catch (err) {
        console.log(`FIXTURE REPLAY ERROR - camera ${cam.id}: ${err}`);
      }
    });
  });

  console.log(replayedCount > 0
    ? `REPLAYED ${replayedCount} FIXTURES - no camera API requests made`
    : `NO FIXTURES FOUND IN ${FIXTURES_DIR} - run once with NODE_ENV=record`);
}






// Download the latest three photos for a camera (reach), one at a time.
// Resolves true only if every photo saved, so a partial download gets retried next run.
async function downloadPhotos(photoArray, photoDest){
  let didDownloadAll = true;
  for(let photoIndex = 0; photoIndex < photoArray.length; photoIndex++){
    const photoUrl = `https://${photoArray[photoIndex].large.host}/${photoArray[photoIndex].large.path}`;
    await waitBeforeNextRequest();
    try {
      await savePhoto(photoUrl, photoDest, photoIndex);
    } catch (err) {
      didDownloadAll = false;
      console.log(`PHOTO DOWNLOAD ERROR - ${photoUrl}: ${err}`);
    }
  }
  return didDownloadAll;
}


// Download image to the (staging) directory. Create directory if it doesn't exist.
// Resolves once the file is fully written.
async function savePhoto(imgPath, imgDest, num){
  const cleanPath = url.parse(imgPath).pathname;
  const fileName = path.basename(cleanPath);
  const fileExt = path.extname(fileName);
  const filePath = `${imgDest}/capture${num+1}${fileExt}`;

  if(!fs.existsSync(imgDest)){
    console.log(`CREATING STAGING FOLDER FOR ${path.relative(STAGING_DIR, imgDest)}`);
    fs.mkdirSync(imgDest, {recursive: true});
  }

  console.log('DOWNLOADING ' + fileName);

  const res = await cameraApiFetch(imgPath);
  if(!res.ok){
    throw `HTTP ${res.status}`;
  }

  await new Promise(function(resolve, reject){
    const fileStream = fs.createWriteStream(filePath);
    res.body.pipe(fileStream);
    res.body.on('error', reject);
    fileStream.on('finish', resolve);
    fileStream.on('error', reject);
  });

  // Record mode keeps a copy for simulate mode (signed image URLs expire after 24 hours)
  if(isRecordingFixtures){
    fs.mkdirSync(FIXTURE_IMAGES_DIR, {recursive: true});
    fs.copyFileSync(filePath, `${FIXTURE_IMAGES_DIR}/${fileName}`);
  }
}






// Function to get and format current server time
function getCurrentTime(){
  const dateObject = new Date();
  const date = (`0${dateObject.getDate()}`).slice(-2);
  const month = (`0${dateObject.getMonth() + 1}`).slice(-2);
  const year = dateObject.getFullYear();
  const hours24 = dateObject.getHours();
  const meridiem = hours24 < 12 ? 'AM' : 'PM';
  const hours12 = hours24 % 12 || 12;
  const minutes = (`0${dateObject.getMinutes()}`).slice(-2);
  const printTime = `${month}/${date}/${year} ${hours12}:${minutes} ${meridiem}`;
  return printTime;
}


// Hours between two dates, rounded
function getHoursBetween(date1, date2){
  return Math.round(Math.abs(new Date(date1) - new Date(date2)) / (1000 * 60 * 60));
}

// Update interval in hours between the two newest captures (dates newest first), or null with fewer than two
function getUpdateIntervalHours(captureDates){
  if(captureDates.length < 2){ return null; }
  return getHoursBetween(captureDates[0], captureDates[1]);
}




// Format a photo's capture time for display, e.g. "11/4, 8:00 AM".
// originDate is the camera's local clock time labelled as UTC, so it's shown in UTC to keep the camera's time;
// the upload `date` is real UTC and is shown in Eastern time.
function formatCaptureTime(photo){
  return new Date(getCaptureDate(photo)).toLocaleString('en-US', {
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: photo.originDate ? 'UTC' : 'America/New_York'
  });
}



// VIEW HELPERS ************************************************************************************************************ //

const ASSET_VERSION = Date.now();
const NUMBER_OF_CAPTURES = 3;

// Low → high color ramp for reference level dots
const LEVEL_COLOR_RAMP = ['#6E88A3', '#4FB3A9', '#8CCB6A', '#E8C547', '#F08A3C', '#E5484D'];

function getLevelColor(levelIndex, levelCount){
  if(levelCount <= 1){ return LEVEL_COLOR_RAMP[0]; }
  const rampPosition = Math.round(levelIndex * (LEVEL_COLOR_RAMP.length - 1) / (levelCount - 1));
  return LEVEL_COLOR_RAMP[rampPosition];
}

function describeUpdateCycle(captureState){
  const intervalHours = Number(captureState.interval);
  return Number.isFinite(intervalHours) && intervalHours > 0 ? `Every ${intervalHours} hrs` : 'N/A';
}

// Captures newest first: index 0 = latest. Earlier captures are labelled from their real timestamps.
function buildCaptureList(imageFolderPath, captureDates, imageVersion){
  const knownCaptureDates = captureDates || [];
  const fallbackLabels = ['Latest', 'Previous', 'Oldest'];
  const captureList = [];

  for(let captureIndex = 0; captureIndex < NUMBER_OF_CAPTURES; captureIndex++){
    let label = fallbackLabels[captureIndex];
    let badge = `${fallbackLabels[captureIndex]} capture`;

    if(captureIndex === 0){
      badge = 'Latest';
    }else if(knownCaptureDates[0] && knownCaptureDates[captureIndex]){
      const hoursEarlier = getHoursBetween(knownCaptureDates[0], knownCaptureDates[captureIndex]);
      label = `-${hoursEarlier} h`;
      badge = `-${hoursEarlier} hours`;
    }

    captureList.push({
      index: captureIndex,
      label: label,
      badge: badge,
      src: `${imageFolderPath}/capture${captureIndex + 1}.jpg?ver=${imageVersion || ASSET_VERSION}`
    });
  }
  return captureList;
}

// Public reaches grouped by state for the Rivers page
function buildRegionList(){
  return Object.keys(gauges).map(function(stateKey){
    const state = gauges[stateKey];
    const publicRivers = Object.keys(state.reaches)
      .filter(function(reachKey){ return state.reaches[reachKey].private !== true; })
      .map(function(reachKey){
        const reach = state.reaches[reachKey];
        const captureState = getReachCaptureState(stateKey, reachKey);
        return {
          name: reach.name,
          url: `/${stateKey}/${reachKey}`,
          thumbnailUrl: `/images/gauges/${stateKey}/${reachKey}/capture1.jpg?ver=${captureState.imageVersion || ASSET_VERSION}`,
          lastCapture: captureState.lastCapture
        };
      });

    return {
      key: stateKey,
      code: stateKey.toUpperCase(),
      name: state.name,
      rivers: publicRivers
    };
  });
}

function renderPage(res, templateName, pageData){
  res.type('.html');
  twing.render(templateName, Object.assign({assetVersion: ASSET_VERSION, liveReload: isDevelopment}, pageData)).then(function(output){
    res.end(output);
  }).catch(function(err){
    console.log(`RENDER ERROR ${templateName}: ${err}`);
    res.status(500).end('Server error');
  });
}



// ROUTES ************************************************************************************************************ //

// Development only: an open event stream. When node --watch restarts the server the stream drops,
// and the page's reload script refreshes once it reconnects.
if(isDevelopment){
  app.get('/dev-reload', function (req, res) {
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    });
    res.flushHeaders();
    res.write('retry: 300\n\n');
  });
}

// Show rivercam.io landing page w' list of public gauges
app.get('/', function (req, res) {
  renderPage(res, 'index.twig', {
    activeNav: 'rivers',
    imageUpdateTime: imageUpdateTime,
    regions: buildRegionList()
  });
});



// About / contact page
app.get('/about', function (req, res) {
  renderPage(res, 'about.twig', {activeNav: 'about'});
});



// Get reach page w' images (including private unlisted ones)
app.get('/:state/:reach', function (req, res) {
  const state = gauges[req.params.state];
  const reach = state && state.reaches.hasOwnProperty(req.params.reach) ? state.reaches[req.params.reach] : null;

  if(!reach){
    res.redirect('/');
    return;
  }

  const levels = (reach.levels || []).map(function(level, levelIndex, allLevels){
    return Object.assign({}, level, {color: getLevelColor(levelIndex, allLevels.length)});
  });
  const imageFolderPath = `/images/gauges/${req.params.state}/${req.params.reach}`;
  const captureState = getReachCaptureState(req.params.state, req.params.reach);

  renderPage(res, 'reach.twig', {
    name: reach.name,
    stateName: state.name,
    addinfo: reach.addinfo,
    updateCycle: describeUpdateCycle(captureState),
    lastCapture: captureState.lastCapture,
    captures: buildCaptureList(imageFolderPath, captureState.captureDates, captureState.imageVersion),
    levels: levels,
    hasLevels: levels.length > 0,
    offline: reach.offline
  });
});


// All other requests back to landing page
app.get('*', function(req, res) {
    res.redirect('/');
});



// STARTUP ************************************************************************************************************ //


function startUp(cronSchedule){
  // RESTORE LAST GOOD DATA; WITH SAVED DATA, FETCHING WAITS FOR THE CRON (A RESTART DOESN'T HIT THE CAMERA API)
  const hasSavedCaptureState = loadCaptureState();

  if(hasSavedCaptureState){
    console.log('STARTUP FETCH SKIPPED - using saved capture state, next fetch on cron');
  } else {
    // NOTHING SAVED YET: LOGIN USERS / FETCH IMAGES NOW
    fetchAllCameras();
  }

  // CRON TO RE-FETCH IMAGES
  cron.schedule(cronSchedule, () => {
    if(isFetchInProgress){
      console.log('\n\n\nCRON SKIPPED - previous fetch still running');
      return;
    }
    console.log('\n\n\nRUNNING CRON at ' + getCurrentTime());

    // RELOAD USERS / GAUGE JSON IN CASE OF UPDATE
    refreshGaugeObjects();

    // LOGIN USERS / FETCH IMAGES
    fetchAllCameras();
  });
}

function startUpOnce(){
  loadCaptureState();
  fetchAllCameras();
}

switch(environment){
  case "production":
    startUp('0 * * * *');   // hourly
    break;
  case "simulate":
    console.log(`SIMULATE MODE - fake camera API from fixtures, a run every 2 minutes${simulatedFailingCameraIds.size ? `, failing cameras: ${Array.from(simulatedFailingCameraIds).join(', ')}` : ''}${isSimulatingUnchangedCaptures ? ', captures unchanged' : ''}`);
    startUp('*/2 * * * *');
    break;
  case "record":
    startUpOnce();
    break;
  default:
    console.log('default startup, replaying saved fixtures');
    replayPhotoResponseFixtures();
}


// EXPRESS SERVER
app.listen(port, () => {
  console.log('Node.js Express server listening on port '+port);
});
