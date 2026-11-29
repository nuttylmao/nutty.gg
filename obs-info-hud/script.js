////////////////
// PARAMETERS //
////////////////

const queryString = window.location.search;
const urlParams = new URLSearchParams(queryString);

const obsServerAddress = urlParams.get("address") || "127.0.0.1";
const obsServerPortRaw = urlParams.get("port");
const obsServerPassword = urlParams.get("password");
const obsMicInput = (urlParams.get("audio") || "").trim();
const background = urlParams.get("background") || "";

// Setup Peak Hold elements and dB Scale automatically
const volumeMother = document.getElementById("theMotherOfAllVolumeContainers");
const leftContainer = document.getElementById("volumeMeterContainerLeft");
const rightContainer = document.getElementById("volumeMeterContainerRight");

if (volumeMother && leftContainer && rightContainer) {
	// 1. Create Peak Hold lines
	const leftPeakLine = document.createElement("div");
	leftPeakLine.id = "peakHoldLeft";
	leftPeakLine.className = "peak-hold-line";
	leftContainer.appendChild(leftPeakLine);

	const rightPeakLine = document.createElement("div");
	rightPeakLine.id = "peakHoldRight";
	rightPeakLine.className = "peak-hold-line";
	rightContainer.appendChild(rightPeakLine);

	// 2. Create Left-Side dB Scale (-60 to 0 dB)
	const dbScale = document.createElement("div");
	dbScale.id = "dbScaleContainer";
	const dbMarks = [0, -5, -10, -15, -20, -25, -30, -35, -40, -45, -50, -55, -60];
	dbMarks.forEach(db => {
		const mark = document.createElement("div");
		mark.className = "db-mark";
		const bottomPercent = ((db + 60) / 60) * 100;
		mark.style.bottom = `${bottomPercent}%`;
		mark.innerHTML = `<span>${db}</span>`;
		dbScale.appendChild(mark);
	});
	volumeMother.appendChild(dbScale);

	// 3. Create Minimalist Input Fader Track (Right Side)
	const faderTrack = document.createElement("div");
	faderTrack.id = "faderTrackContainer";
	const faderFill = document.createElement("div");
	faderFill.id = "faderFillBar";
	faderTrack.appendChild(faderFill);
	volumeMother.appendChild(faderTrack);
}

// Peak Hold state tracking
let peakHoldState = {
	left: { percent: 0, holdUntil: 0 },
	right: { percent: 0, holdUntil: 0 }
};

if (volumeMother) {
	volumeMother.style.visibility = obsMicInput !== "" ? "visible" : "hidden";
}

if (background != "")
{
	document.body.style.backgroundImage = `url("frames/${background}.png")`
}

// ── Required-parameter validation ──────────────────────────────────────────
function validateRequiredParams() {
	const errors = [];

	if (!obsServerPassword || obsServerPassword.trim() === "") {
		errors.push("Missing required parameter: password");
	}

	if (obsServerPortRaw === null) {
		errors.push("Missing required parameter: port");
	} else {
		const portNum = Number(obsServerPortRaw);
		if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
			errors.push(`Invalid port value: "${obsServerPortRaw}" (must be an integer 1–65535)`);
		}
	}

	return errors;
}

const paramErrors = validateRequiredParams();
if (paramErrors.length > 0) {
	const main = document.getElementById("mainContainer");
	if (main) main.style.visibility = "hidden";

	const statusEl = document.getElementById("connectionStatus") || document.body;
	statusEl.innerHTML = `
		<div style="position:relative; z-index:9999; color:#ff4d4d; background:rgba(0,0,0,0.85); font-family:sans-serif; padding:20px; max-width:600px;">
			<strong>OBS HUD configuration error</strong><br><br>
			${paramErrors.map(e => `• ${e}`).join("<br>")}
			<br><br>
			Expected format:<br>
			<code>?password=YOUR_PASSWORD&amp;port=4455</code> (optional: <code>&amp;audio=YOUR_MIC_SOURCE</code>)
			<br><br>
			Current URL parameters:<br>
			<code>${window.location.search || "(none)"}</code>
		</div>
	`;

	throw new Error("Invalid OBS HUD URL parameters:\n" + paramErrors.join("\n"));
}

const obsServerPort = obsServerPortRaw; // string is fine for URL construction

let isAuthenticated = false;
let reconnectTimer = null;
let previousOutputTimecode = 0;
let previousOutputBytes = 0;
let activeFps;
								const connectionStatus = new ConnectionStatus({
	showDelay: 1000,
	disconnectedMessage: "Connecting to OBS..."
});

connectionStatus.setConnected(false);

let ws = null;

function connectws() {
	if ("WebSocket" in window) {
		if (reconnectTimer) {
			clearTimeout(reconnectTimer);
			reconnectTimer = null;
		}

		ws = new WebSocket("ws://" + obsServerAddress + ":" + obsServerPort + "/");

		// Reconnect
		ws.onclose = function (event) {
			isAuthenticated = false;
			connectionStatus.setConnected(false);
			document.getElementById("mainContainer").style.visibility = "hidden";

			// OBS WebSocket closes with code 4009 on authentication failure
			if (event && event.code === 4009) {
				console.error("OBS WebSocket authentication failed. Update the password in the browser source URL and refresh.");
				return; // do not reconnect
			}

			if (!reconnectTimer) {
				reconnectTimer = setTimeout(connectws, 5000);
			}
		};

		ws.onopen = async function () {
		};

		ws.onmessage = async function (event) {
			let data = JSON.parse(event.data);

			switch (data.op) {
				case 0:		// Hello OpCode
				case 3:		// Reidentify OpCode
					let salt = data.d.authentication != null ? data.d.authentication.salt : "";
					let challenge = data.d.authentication != null ? data.d.authentication.challenge : "";

					let secret = await sha256(obsServerPassword + salt);
					let base64_secret = hexToBase64(secret);
					let auth_string = await sha256(base64_secret + challenge);
					let base64_auth_string = hexToBase64(auth_string);

					const eventSubs = obsMicInput !== ""
						? (1 << 2) | (1 << 3) | (1 << 7) | (1 << 16)
						: (1 << 2) | (1 << 3) | (1 << 7);

					if (ws && ws.readyState === WebSocket.OPEN) {
						ws.send(
							JSON.stringify({
								op: 1,
								d: {
									rpcVersion: 1,
									authentication: base64_auth_string,
									eventSubscriptions: eventSubs
								}
							})
						);
					}

					break;

				case 2:		// Identify OpCode
					console.log("Connected to OBS!");
					isAuthenticated = true;
					connectionStatus.setConnected(true);
					document.getElementById("mainContainer").style.visibility = "visible";
					if (obsMicInput != "") {
						CheckMicInActiveScene();
						GetInputVolume();
					}
					break;
				case 5:		// Event OpCode
					switch (data.d.eventType) {
						case ("CurrentProgramSceneChanged"):
							if (obsMicInput != "") {
								CheckMicInActiveScene();
								GetInputVolume();
							}
							break;
						case ("SceneItemEnableStateChanged"):
							if (obsMicInput != "") CheckMicInActiveScene();
							break;
						case ("InputVolumeMeters"):
							if (obsMicInput === "") break;
							
							let eventData = data.d.eventData;
							eventData.inputs.forEach((input) => {
								if (input.inputName == obsMicInput) {
									if (input.inputLevelsMul.length == 0) {
										document.getElementById("theMotherOfAllVolumeContainers").style.visibility = `hidden`;
									}
									else {
										// Safety net: if OBS is actively streaming live meter channels for a mic
										// that has never been seen as a scene item, it is a Global Audio Device
										if (!everSeenAsSceneItem && !micInCurrentScene) {
											SetMicSceneStatus(true);
										}

										let leftMeter = document.getElementById("theGreenShitThatsInsideTheOtherContainerLeft");
										let rightMeter = document.getElementById("theGreenShitThatsInsideTheOtherContainerRight");

										// inputLevelsMul[channel][1] is post-fader peak (matches OBS mixer bars)
										let leftMul = input.inputLevelsMul[0][1];
										let rightMul = input.inputLevelsMul.length > 1 ? input.inputLevelsMul[1][1] : leftMul;

										let leftData = GetObsMeterData(leftMul);
										let rightData = GetObsMeterData(rightMul);

										// Animate top-down dark masks
										TweenMax.to(leftMeter, 0.08, { height: leftData.mask + "%", ease: Linear.easeNone, overwrite: "auto" });
										TweenMax.to(rightMeter, 0.08, { height: rightData.mask + "%", ease: Linear.easeNone, overwrite: "auto" });

										// Update Peak Hold Indicators
										UpdatePeakHold("left", leftData.percent, "peakHoldLeft");
										UpdatePeakHold("right", rightData.percent, "peakHoldRight");

										document.getElementById("theMotherOfAllVolumeContainers").style.visibility = `visible`;
									}
								}
							});
							break;
						case ("InputVolumeChanged"):
							if (data.d.eventData.inputName === obsMicInput) {
								UpdateFaderBar(data.d.eventData.inputVolumeDb);
							}
							break;
					}
					break;
				case 7:		// RequestResponse OpCode
					switch (data.d.requestType) {
						case "GetStats":
							{
								let responseData = data.d.responseData;
								activeFps = `${responseData.activeFps.toFixed(1)}`;
								const cpu = `${responseData.cpuUsage.toFixed(1)}%`;
								const memory = `${responseData.memoryUsage.toFixed(1)}MB`;
								
								const averageFrameRenderTime = `${responseData.averageFrameRenderTime.toFixed(1)}ms`;
								const outputSkippedFrames = responseData.outputSkippedFrames;
								const outputTotalFrames = responseData.outputTotalFrames;
								const outputSkippedFramesPerc = outputTotalFrames > 0 ? `${(100 * outputSkippedFrames / outputTotalFrames).toFixed(1)}%` : `0%`;
								const renderSkippedFrames = responseData.renderSkippedFrames;
								const renderTotalFrames = responseData.renderTotalFrames;
								const renderSkippedFramesPerc = `${(100 * renderSkippedFrames / renderTotalFrames).toFixed(1)}%`

								document.getElementById("statsLabel").innerHTML = `CPU: ${cpu} • MEM: ${memory} • RENDER TIME: ${averageFrameRenderTime}`;
								document.getElementById("advancedStatsLabel").innerHTML = `MISSED FRAMES ${outputSkippedFramesPerc} • SKIPPED FRAMES ${renderSkippedFramesPerc}`;
								document.getElementById("fps").innerHTML = `${activeFps}`;

								GetVideoSettings();
							}
							break;
						case "GetVideoSettings":
							{
								let responseData = data.d.responseData;
								const fpsNumerator = responseData.fpsNumerator;
								const fpsDenominator = responseData.fpsDenominator;

								const fps = fpsNumerator / fpsDenominator;
								const fpsMeterValue = activeFps / fps;

								let fpsMeter = document.getElementById("fpsMeter");
								var tl = new TimelineMax();
								tl
									.to(fpsMeter, 0.1, { height: + 100 * fpsMeterValue + "%", ease: Linear.easeNone });

								if (fpsMeterValue >= 1)
									document.getElementById("fpsMeter").style.backgroundColor = `#37d247`;
								else if (fpsMeterValue > 0.9)
									document.getElementById("fpsMeter").style.backgroundColor = `#e5af24`;
								else
									document.getElementById("fpsMeter").style.backgroundColor = `#D12025`;
							}
							break;
						case "GetRecordStatus":
							{
								let responseData = data.d.responseData;

								if (responseData.outputActive === false) {
									document.getElementById("recordingLabel").innerHTML = ``;
									document.getElementById("recordTimecodeLabel").innerHTML = ``;
									document.getElementById("recordOutputFilesize").innerHTML = ``;
									document.getElementById("recordingRing").style.visibility = 'hidden';
									document.getElementById("recordInfo").style.visibility = `hidden`;
								}
								else {
									document.getElementById("recordingLabel").innerHTML = `REC 🔴`;
									document.getElementById("recordTimecodeLabel").innerHTML = `${RemoveMilliseconds(responseData.outputTimecode)}`;
									document.getElementById("recordOutputFilesize").innerHTML = `${ConvertToMegabytes(responseData.outputBytes)}MB`;
									document.getElementById("recordingRing").style.visibility = 'visible';
									document.getElementById("recordInfo").style.visibility = `visible`;
								}
							}
							break;
						case "GetStreamStatus":
							{
								let responseData = data.d.responseData;

								if (responseData.outputActive === false) {
									document.getElementById("streamingRing").style.visibility = 'hidden';
									document.getElementById("streamInfo").style.visibility = `hidden`;
								}
								else {
									let outputTimecode = TimeToMilliseconds(responseData.outputTimecode);
									let outputBytes = responseData.outputBytes;

									let kbps = ((outputBytes - previousOutputBytes) / (outputTimecode - previousOutputTimecode) * 8);

									previousOutputTimecode = outputTimecode;
									previousOutputBytes = outputBytes;

									document.getElementById("streamBitrateLabel").innerHTML = `${Math.floor(kbps)} kb/s`;
									document.getElementById("streamTimecodeLabel").innerHTML = `${RemoveMilliseconds(responseData.outputTimecode)}`;
									GetStreamServiceSettings();

									document.getElementById("streamingRing").style.visibility = 'visible';
									document.getElementById("streamInfo").style.visibility = `visible`;
								}
							}
							break;
						case "GetStreamServiceSettings":
							{
								let responseData = data.d.responseData;
								switch (responseData.streamServiceSettings.service) {
									case "Twitch":
										document.getElementById("streamPlatformLabel").innerHTML = "🟣 Twitch";
										break;
									case "YouTube":
										document.getElementById("streamPlatformLabel").innerHTML = "🔴 YouTube";
										break;
									case undefined:
										document.getElementById("streamPlatformLabel").innerHTML = "🔴 LIVE";
										break;
									default:
										document.getElementById("streamPlatformLabel").innerHTML = `🔴 ${responseData.streamServiceSettings.service}`;
										break;
								}
							}
							break;
						case "GetProfileList":
							{
								let responseData = data.d.responseData;
								document.getElementById("profileLabel").innerHTML = `Profile: ${responseData.currentProfileName}`;
							}
							break;
						case "GetInputMute":
							{
								let responseData = data.d.responseData;
								//console.log(responseData);
								if (responseData.inputMuted)
									document.getElementById("micMuteIcon").style.visibility = `visible`;
								else
									document.getElementById("micMuteIcon").style.visibility = `hidden`;
							}
							break;
						case "GetInputVolume":
							{
								let responseData = data.d.responseData;
								if (responseData && typeof responseData.inputVolumeDb === "number") {
									UpdateFaderBar(responseData.inputVolumeDb);
								}
							}
							break;
						case "GetCurrentProgramScene":
							{
								let responseData = data.d.responseData;
								if (responseData && responseData.currentProgramSceneName) {
									activeSceneCheckId = CreateGuid();
									pendingSceneChecks[activeSceneCheckId] = { found: false, pendingRequests: 1 };
									RequestSceneItemsForCheck(responseData.currentProgramSceneName, activeSceneCheckId, false);
								}
							}
							break;
						case "GetSceneItemList":
						case "GetGroupSceneItemList":
							{
								let requestId = data.d.requestId;
								let check = pendingSceneChecks[requestId];
								if (check) {
									check.pendingRequests--;
									let items = data.d.responseData?.sceneItems || [];
									for (let item of items) {
										if (!item.sceneItemEnabled) continue;

										if (item.sourceName === obsMicInput) {
											check.found = true;
										} else if (item.isGroup) {
											check.pendingRequests++;
											RequestSceneItemsForCheck(item.sourceName, requestId, true);
										} else if (item.sourceType === "OBS_SOURCE_TYPE_SCENE") {
											check.pendingRequests++;
											RequestSceneItemsForCheck(item.sourceName, requestId, false);
										}
									}

									if (check.found) {
										SetMicSceneStatus(true);
										delete pendingSceneChecks[requestId];
									} else if (check.pendingRequests <= 0) {
										SetMicSceneStatus(false);
										delete pendingSceneChecks[requestId];
									}
								}
							}
							break;
					}
					break;
			}
		};
	}
}


//////////////////////
// HELPER FUNCTIONS //
//////////////////////

function GetObsMeterData(mul) {
	const minDb = -60.0;
	const maxDb = 0.0;

	if (!mul || mul <= 0) {
		return { percent: 0, mask: 100 };
	}

	const db = 20 * Math.log10(mul);
	const clampedDb = Math.max(minDb, Math.min(maxDb, db));
	const percent = ((clampedDb - minDb) / (maxDb - minDb)) * 100;

	return { percent: percent, mask: 100 - percent };
}

function UpdatePeakHold(channel, currentPercent, elementId) {
	const el = document.getElementById(elementId);
	if (!el) return;

	const now = Date.now();
	const state = peakHoldState[channel];

	// If current volume hits or exceeds the stored peak, jump immediately and hold for 1.5s
	if (currentPercent >= state.percent) {
		state.percent = currentPercent;
		state.holdUntil = now + 1500;
		TweenMax.killTweensOf(el);
		el.style.bottom = `${state.percent}%`;
	} 
	// Once the 1.5s hold expires, decay the peak line smoothly downward
	else if (now > state.holdUntil && state.percent > 0) {
		state.percent = Math.max(currentPercent, state.percent - 1.5);
		TweenMax.to(el, 0.08, { bottom: `${state.percent}%`, ease: Linear.easeNone, overwrite: "auto" });
	}

	// Match the peak line color to the OBS zone it sits in
	if (state.percent >= 83.33) {
		el.style.backgroundColor = "#ff4d4d"; // Bright Red (-10 to 0 dB)
	} else if (state.percent >= 66.67) {
		el.style.backgroundColor = "#ffd24d"; // Bright Yellow (-20 to -10 dB)
	} else {
		el.style.backgroundColor = "#52ff63"; // Bright Green (-60 to -20 dB)
	}
}

let activeSceneCheckId = null;
let pendingSceneChecks = {};
let micInCurrentScene = false;
let everSeenAsSceneItem = false;

function CheckMicInActiveScene() {
	if (!obsMicInput || !ws || ws.readyState !== WebSocket.OPEN) return;
	obswsSendRequest(ws, {
		"requestType": "GetCurrentProgramScene",
		"requestId": CreateGuid(),
		"requestData": {}
	});
}

function RequestSceneItemsForCheck(sceneOrGroupName, checkId, isGroup) {
	obswsSendRequest(ws, {
		"requestType": isGroup ? "GetGroupSceneItemList" : "GetSceneItemList",
		"requestId": checkId,
		"requestData": {
			"sceneName": sceneOrGroupName
		}
	});
}

function applyMicLabels(isActive) {
	const leftLabel = document.getElementById("micLabelLeft");
	const rightLabel = document.getElementById("micLabelRight");
	const faderFill = document.getElementById("faderFillBar");
	if (!leftLabel || !rightLabel) return;

	if (isActive) {
		leftLabel.textContent = "L";
		rightLabel.textContent = "R";
		leftLabel.classList.remove("mic-missing");
		rightLabel.classList.remove("mic-missing");
		if (faderFill) faderFill.classList.remove("mic-missing");
	} else {
		leftLabel.textContent = "N";
		rightLabel.textContent = "O";
		leftLabel.classList.add("mic-missing");
		rightLabel.classList.add("mic-missing");
		if (faderFill) faderFill.classList.add("mic-missing");
	}
}

function SetMicSceneStatus(isInScene) {
	micInCurrentScene = isInScene;
	if (isInScene) {
		everSeenAsSceneItem = true;
	}
	applyMicLabels(isInScene);
}

function GetInputVolume() {
	if (!obsMicInput || !ws || ws.readyState !== WebSocket.OPEN) return;
	obswsSendRequest(ws, {
		"requestType": "GetInputVolume",
		"requestId": CreateGuid(),
		"requestData": {
			"inputName": obsMicInput
		}
	});
}

function UpdateFaderBar(volumeDb) {
	const fillEl = document.getElementById("faderFillBar");
	if (!fillEl) return;

	const minDb = -60.0;
	const maxDb = 0.0;

	if (volumeDb === null || volumeDb <= minDb || !isFinite(volumeDb)) {
		fillEl.style.height = "0%";
		fillEl.classList.remove("boosted");
		return;
	}

	const clampedDb = Math.max(minDb, Math.min(maxDb, volumeDb));
	const percent = ((clampedDb - minDb) / (maxDb - minDb)) * 100;
	fillEl.style.height = `${percent}%`;

	if (volumeDb > 0.05) {
		fillEl.classList.add("boosted");
	} else {
		fillEl.classList.remove("boosted");
	}
}

	function obswsSendRequest(ws, data) {
		if (ws && ws.readyState === WebSocket.OPEN && isAuthenticated) {
			ws.send(
				JSON.stringify({
					"op": 6,
					"d": data
				})
			);
		}
	}

function TimeToMilliseconds(hms) {
	const [hours, minutes, seconds] = hms.split(':');
	const totalSeconds = (+hours) * 60 * 60 + (+minutes) * 60 + (+seconds);
	return totalSeconds * 1000;
}

function RemoveMilliseconds(timecode) {
	const parts = timecode.split('.');
	return parts[0];
}

function ConvertToMegabytes(bytes) {
	return ((bytes / 1024) / 1024).toFixed(2);
}

function CreateGuid() {
	function _p8(s) {
		var p = (Math.random().toString(16) + "000000000").substr(2, 8);
		return s ? "-" + p.substr(0, 4) + "-" + p.substr(4, 4) : p;
	}
	return _p8() + _p8(true) + _p8(true) + _p8();
}

function sha256(ascii) {
	function rightRotate(value, amount) {
		return (value >>> amount) | (value << (32 - amount));
	};

	var mathPow = Math.pow;
	var maxWord = mathPow(2, 32);
	var lengthProperty = 'length'
	var i, j; // Used as a counter across the whole file
	var result = ''

	var words = [];
	var asciiBitLength = ascii[lengthProperty] * 8;

	//* caching results is optional - remove/add slash from front of this line to toggle
	// Initial hash value: first 32 bits of the fractional parts of the square roots of the first 8 primes
	// (we actually calculate the first 64, but extra values are just ignored)
	var hash = sha256.h = sha256.h || [];
	// Round constants: first 32 bits of the fractional parts of the cube roots of the first 64 primes
	var k = sha256.k = sha256.k || [];
	var primeCounter = k[lengthProperty];
	/*/
	var hash = [], k = [];
	var primeCounter = 0;
	//*/

	var isComposite = {};
	for (var candidate = 2; primeCounter < 64; candidate++) {
		if (!isComposite[candidate]) {
			for (i = 0; i < 313; i += candidate) {
				isComposite[i] = candidate;
			}
			hash[primeCounter] = (mathPow(candidate, .5) * maxWord) | 0;
			k[primeCounter++] = (mathPow(candidate, 1 / 3) * maxWord) | 0;
		}
	}

	ascii += '\x80' // Append Ƈ' bit (plus zero padding)
	while (ascii[lengthProperty] % 64 - 56) ascii += '\x00' // More zero padding
	for (i = 0; i < ascii[lengthProperty]; i++) {
		j = ascii.charCodeAt(i);
		if (j >> 8) return; // ASCII check: only accept characters in range 0-255
		words[i >> 2] |= j << ((3 - i) % 4) * 8;
	}
	words[words[lengthProperty]] = ((asciiBitLength / maxWord) | 0);
	words[words[lengthProperty]] = (asciiBitLength)

	// process each chunk
	for (j = 0; j < words[lengthProperty];) {
		var w = words.slice(j, j += 16); // The message is expanded into 64 words as part of the iteration
		var oldHash = hash;
		// This is now the undefinedworking hash", often labelled as variables a...g
		// (we have to truncate as well, otherwise extra entries at the end accumulate
		hash = hash.slice(0, 8);

		for (i = 0; i < 64; i++) {
			var i2 = i + j;
			// Expand the message into 64 words
			// Used below if 
			var w15 = w[i - 15], w2 = w[i - 2];

			// Iterate
			var a = hash[0], e = hash[4];
			var temp1 = hash[7]
				+ (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25)) // S1
				+ ((e & hash[5]) ^ ((~e) & hash[6])) // ch
				+ k[i]
				// Expand the message schedule if needed
				+ (w[i] = (i < 16) ? w[i] : (
					w[i - 16]
					+ (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3)) // s0
					+ w[i - 7]
					+ (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10)) // s1
				) | 0
				);
			// This is only used once, so *could* be moved below, but it only saves 4 bytes and makes things unreadble
			var temp2 = (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22)) // S0
				+ ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2])); // maj

			hash = [(temp1 + temp2) | 0].concat(hash); // We don't bother trimming off the extra ones, they're harmless as long as we're truncating when we do the slice()
			hash[4] = (hash[4] + temp1) | 0;
		}

		for (i = 0; i < 8; i++) {
			hash[i] = (hash[i] + oldHash[i]) | 0;
		}
	}

	for (i = 0; i < 8; i++) {
		for (j = 3; j + 1; j--) {
			var b = (hash[i] >> (j * 8)) & 255;
			result += ((b < 16) ? 0 : '') + b.toString(16);
		}
	}
	return result;
};

function hexToBase64(hexstring) {
	return btoa(hexstring.match(/\w{2}/g).map(function (a) {
		return String.fromCharCode(parseInt(a, 16));
	}).join(""));
}



//////////////////////
// WEBSOCKET STATUS //
//////////////////////

connectws();

setInterval(GetStreamStatus, 1000);
function GetStreamStatus() {
	if (ws.readyState !== WebSocket.CLOSED) {
		let data =
		{
			"requestType": "GetStreamStatus",
			"requestId": CreateGuid(),
			"requestData": {
			}
		}
		obswsSendRequest(ws, data);
	}
}

function GetStreamServiceSettings() {
	let data =
	{
		"requestType": "GetStreamServiceSettings",
		"requestId": CreateGuid(),
		"requestData": {
		}
	}
	obswsSendRequest(ws, data);
}

setInterval(GetProfileList, 200);
function GetProfileList() {
	let data =
	{
		"requestType": "GetProfileList",
		"requestId": CreateGuid(),
		"requestData": {
		}
	}
	obswsSendRequest(ws, data);
}

setInterval(GetStats, 1000);
function GetStats() {
	let data =
	{
		"requestType": "GetStats",
		"requestId": CreateGuid(),
		"requestData": {
		}
	}
	obswsSendRequest(ws, data);
}

setInterval(GetRecordStatus, 500);
function GetRecordStatus() {
	let data =
	{
		"requestType": "GetRecordStatus",
		"requestId": CreateGuid(),
		"requestData": {
		}
	}
	obswsSendRequest(ws, data);
}


if (obsMicInput != "")
{
	setInterval(GetInputMute, 500);
	function GetInputMute() {
		let data =
		{
			"requestType": "GetInputMute",
			"requestId": CreateGuid(),
			"requestData": {
				"inputName": obsMicInput
			}
		}
		obswsSendRequest(ws, data);
	}
}


function GetVideoSettings() {
	let data =
	{
		"requestType": "GetVideoSettings",
		"requestId": CreateGuid(),
		"requestData": {
		}
	}
	obswsSendRequest(ws, data);
}