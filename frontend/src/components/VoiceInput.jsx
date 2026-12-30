import React, { useLayoutEffect, useRef, useState } from 'react';
import axios from 'axios';
import createChatRequestId from '../createChatRequestId';
import './VoiceInput.css';

const END_PAUSE_MS = 4000;
const MAX_FILE_SIZE = 10 * 1024 * 1024;

function stopRecorder(capture) {
  if (capture.recorder?.state === 'recording') capture.recorder.stop();
}

function releaseMicrophone(capture) {
  clearInterval(capture.monitor);
  clearTimeout(capture.timer);
  capture.stream?.getTracks().forEach(track => track.stop());
  if (capture.context && capture.context.state !== 'closed') {
    capture.context.close().catch(() => {});
    capture.context = null;
  }
}

// Detect the end of a whole utterance independently of the dictation engine.
function monitorPause(capture) {
  const context = capture.context;
  if (!context) return;
  const analyser = context.createAnalyser();
  analyser.fftSize = 2048;
  context.createMediaStreamSource(capture.stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  const started = performance.now();
  let lastSpeech = 0;
  capture.monitor = setInterval(() => {
    if (context.state !== 'running') return;
    analyser.getFloatTimeDomainData(samples);
    capture.sampled = true;
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    const rms = Math.sqrt(energy / samples.length);
    const now = performance.now();
    if (rms > 0.001) capture.hasSignal = true;
    if (rms > 0.009) lastSpeech = now;
    if ((lastSpeech && now - lastSpeech >= END_PAUSE_MS) ||
        (!capture.hasSignal && now - started >= 15000)) stopRecorder(capture);
  }, 80);
}

function VoiceInput({ onTranscript, onStatus, apiBaseUrl, disabled }) {
  const [phase, setPhase] = useState('idle');
  const [fileFallback, setFileFallback] = useState(false);
  const active = useRef(null);
  const audioFile = useRef(null);
  const transcriptHandler = useRef(onTranscript);

  useLayoutEffect(() => { transcriptHandler.current = onTranscript; }, [onTranscript]);
  useLayoutEffect(() => () => {
    const capture = active.current;
    active.current = null;
    if (!capture) return;
    capture.controller.abort();
    stopRecorder(capture);
    releaseMicrophone(capture);
    capture.recognition?.abort();
  }, []);

  const show = (next, text) => { setPhase(next); onStatus(text); };
  const finish = (text = '') => {
    active.current = null;
    show('idle', text);
  };

  const deliver = async capture => {
    try {
      if (!capture.text) {
        show('transcribing', 'Transcribing your recording…');
        const form = new FormData();
        form.append('audio', capture.blob, capture.name);
        const { data } = await axios.post(apiBaseUrl + '/api/voice/transcribe', form, {
          signal: capture.controller.signal, timeout: 45000,
        });
        if (active.current !== capture) return;
        capture.text = data.text?.trim();
        if (!capture.text) return finish('No speech detected. Tap the microphone to speak again.');
        capture.blob = null;
      }
      show('sending', 'Sending voice message…');
      const sent = await transcriptHandler.current(capture.text, capture.requestId);
      if (active.current !== capture) return;
      if (sent === false) show('retry', 'Tap retry to send your voice message.');
      else finish();
    } catch {
      if (active.current === capture) show('retry', 'Your recording is ready. Tap retry to continue.');
    }
  };

  const newCapture = () => {
    const capture = { controller: new AbortController(), requestId: createChatRequestId() };
    active.current = capture;
    return capture;
  };

  const selectRecording = event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file || active.current) return;
    if (file.size > MAX_FILE_SIZE) return finish('Choose an audio recording under 10 MB.');
    const capture = newCapture();
    capture.blob = file;
    capture.name = file.name;
    deliver(capture);
  };

  const listening = (autoStop = true) => show('listening', autoStop
    ? 'Listening... Tap the microphone to send now, or pause for four seconds.'
    : 'Listening... Tap the microphone to send.');

  const record = async capture => {
    show('starting', 'Opening microphone…');
    try {
      // Safari may require a user gesture to activate the audio context.
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (AudioContext) {
        try {
          capture.context = new AudioContext();
          capture.context.resume().catch(() => {});
        } catch { /* Manual stop is available without audio analysis. */ }
      }
      capture.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (active.current !== capture) return releaseMicrophone(capture);
      const recorder = new MediaRecorder(capture.stream);
      capture.recorder = recorder;
      const chunks = [];
      let size = 0;
      recorder.ondataavailable = ({ data }) => {
        if (!data.size) return;
        chunks.push(data);
        size += data.size;
        if (size >= MAX_FILE_SIZE - 512 * 1024) stopRecorder(capture);
      };
      recorder.onerror = () => {
        releaseMicrophone(capture);
        if (active.current === capture) finish('Check your microphone connection and tap to record again.');
      };
      recorder.onstop = () => {
        const silent = capture.sampled && !capture.hasSignal;
        releaseMicrophone(capture);
        if (active.current !== capture) return;
        if (!size || silent) return finish('No speech detected. Tap the microphone to speak again.');
        const type = recorder.mimeType || chunks[0].type;
        const ext = type.includes('mp4') ? 'mp4' : type.includes('ogg') ? 'ogg' : 'webm';
        capture.blob = new Blob(chunks, { type });
        capture.name = 'voice.' + ext;
        deliver(capture);
      };
      recorder.start(1000);
      try { monitorPause(capture); } catch { /* The stop button still sends the recording. */ }
      listening(Boolean(capture.monitor));
    } catch (error) {
      releaseMicrophone(capture);
      if (active.current === capture) finish(error.name === 'NotAllowedError'
        ? 'Allow microphone access in your browser to record a message.'
        : 'Select a working microphone in your browser and tap to record again.');
    }
  };

  const dictate = (capture, Recognition) => {
    const recognition = new Recognition();
    capture.recognition = recognition;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = navigator.language || 'en-US';
    recognition.onresult = event => {
      if (active.current !== capture) return;
      capture.text = Array.from(event.results, result => result[0].transcript.trim()).filter(Boolean).join(' ');
      clearTimeout(capture.timer);
      capture.timer = setTimeout(() => recognition.stop(), END_PAUSE_MS);
    };
    recognition.onend = () => {
      clearTimeout(capture.timer);
      if (active.current !== capture) return;
      if (capture.text) deliver(capture);
      else finish('No speech detected. Tap the microphone to speak again.');
    };
    recognition.onerror = event => {
      clearTimeout(capture.timer);
      if (active.current !== capture) return;
      finish(event.error === 'not-allowed'
        ? 'Allow microphone access in your browser to record a message.'
        : 'Choose an audio file to send your voice message.');
      if (event.error !== 'not-allowed') setFileFallback(true);
    };
    recognition.start();
    listening();
  };

  const handleClick = () => {
    const current = active.current;
    if (current) {
      if (phase === 'retry') return deliver(current);
      if (current.recognition && phase === 'listening') current.recognition.stop();
      else stopRecorder(current);
      return;
    }
    window.speechSynthesis?.cancel();
    if (navigator.mediaDevices?.getUserMedia && window.MediaRecorder) return record(newCapture());
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (Recognition && !fileFallback) {
      try { return dictate(newCapture(), Recognition); } catch { finish(); }
    }
    audioFile.current?.click();
  };

  const label = { idle: 'Start voice input', starting: 'Opening microphone', listening: 'Stop voice input',
    transcribing: 'Transcribing recording', sending: 'Sending voice message', retry: 'Retry voice message' }[phase];

  return (
    <>
      <input ref={audioFile} type="file" accept="audio/*,.m4a,.webm,.mp4" capture="user" hidden onChange={selectRecording} />
      {phase === 'retry' && <button type="button" onClick={() => finish()}>Discard recording</button>}
      <button type="button" className={`voice-input-btn ${phase === 'listening' ? 'listening' : ''}`}
        onClick={handleClick} aria-label={label} title={label}
        disabled={phase !== 'listening' && (disabled || !['idle', 'retry'].includes(phase))}>
        {phase === 'retry' ? '↻' : <img src="/mic.png" alt="" />}
      </button>
    </>
  );
}

export default VoiceInput;
