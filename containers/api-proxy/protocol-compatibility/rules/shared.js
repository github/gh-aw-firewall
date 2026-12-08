'use strict';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.length > 0;
const positive = value => Number.isSafeInteger(value) && value > 0;
const jsonResult = value => value !== null && value !== undefined &&
  (typeof value === 'string' || typeof value === 'boolean' ||
    typeof value === 'number' && Number.isFinite(value) || typeof value === 'object');
const only = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const present = (body, key) => Object.hasOwn(body, key);

function featureFor(key) {
  if (/cache/.test(key)) return 'cache_controls';
  if (/reasoning|thinking/.test(key)) return 'reasoning_content';
  if (key === 'refusal') return 'refusal';
  if (/audio/.test(key)) return 'audio';
  if (['store', 'metadata', 'include', 'truncation', 'previous_response_id'].includes(key)) return 'stateful_fields';
  return 'unknown_fields';
}

function nested(value, keys, feature, add) {
  if (!object(value)) { add(feature, 'request_shape_unverified', false); return false; }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) add(featureFor(key) === 'unknown_fields' ? feature : featureFor(key),
      key === 'refusal' ? 'refusal_loss' : /cache/.test(key) ? 'cache_controls_unverified' : 'unknown_nested_field',
      key === 'refusal');
  }
  return true;
}

module.exports = { object, nonempty, positive, jsonResult, only, present, featureFor, nested };
