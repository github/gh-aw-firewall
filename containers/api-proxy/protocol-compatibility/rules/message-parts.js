'use strict';

const { object, nonempty, jsonResult, present } = require('./shared');
const { checkToolCall } = require('./tools');

function checkParts(content, role, { messages, responses, add, use, nested }) {
  use('message_text');
  if (typeof content === 'string') {
    if (messages && !content) add('message_text', 'turn_boundary_loss');
    return;
  }
  if (content === null || content === undefined) {
    if (messages && role !== 'assistant') add('message_text', 'turn_boundary_loss');
    return;
  }
  if (!Array.isArray(content)) { add('message_text', 'request_shape_unverified', false); return; }
  if (messages && !content.length) add('message_text', 'turn_boundary_loss');
  for (const part of content) {
    if (!object(part)) { add('message_text', 'request_shape_unverified', false); continue; }
    const texts = responses ? ['input_text', 'output_text'] : messages
      ? ['text', 'input_text', 'output_text'] : ['text'];
    if (texts.includes(part.type)) {
      nested(part, ['type', 'text'], 'message_text');
      if (typeof part.text !== 'string') add('message_text', 'request_shape_unverified', false);
      if (messages && !part.text) add('message_text', 'content_loss');
    } else if (part.type === (responses ? 'input_image' : 'image_url')) {
      use('image_input');
      nested(part, responses ? ['type', 'image_url', 'detail'] : ['type', 'image_url'], 'image_input');
      const image = part.image_url;
      if (!responses && object(image)) nested(image, ['url', 'detail'], 'image_input');
      const url = typeof image === 'string' ? image : responses ? undefined : image?.url;
      if (!nonempty(url)) add('image_input', 'request_shape_unverified', false);
      const detail = responses ? part.detail : image?.detail;
      if (detail !== undefined && !['auto', 'low', 'high'].includes(detail)) {
        add('image_input', 'condition_unverified', false);
      }
      if (messages && detail !== undefined) add('image_input', 'image_fields_lost');
      if (messages && !(typeof url === 'string' &&
          (/^https:\/\//i.test(url) || /^data:[^;,]+;base64,.+$/s.test(url)))) {
        add('image_input', 'condition_unverified', false);
      }
    } else {
      const feature = /audio/.test(part.type || '') ? 'audio'
        : /reasoning|thinking/.test(part.type || '') ? 'reasoning_content' : 'other_modalities';
      add(feature, 'modality_unsupported');
    }
  }
}

function checkMessages(body, context) {
  const { messages, responses, add, use, nested } = context;
  use('message_roles');
  if (responses && typeof body.input === 'string') use('message_text');
  else {
    const items = responses ? body.input : body.messages;
    if (!Array.isArray(items)) add('message_roles', 'request_shape_unverified', false);
    else {
      let previousRole = null;
      let systemCount = 0;
      for (const [index, item] of items.entries()) {
        if (responses && item?.type === 'function_call') { checkToolCall(item, true, context); continue; }
        if (responses && item?.type === 'function_call_output') {
          use('function_tools');
          nested(item, ['type', 'id', 'status', 'call_id', 'output'], 'function_tools');
          if (!nonempty(item.call_id) || !jsonResult(item.output)) add('function_tools', 'tool_shape_invalid');
          continue;
        }
        if (responses && item?.type && item.type !== 'message') {
          add(/reasoning/.test(item.type) ? 'reasoning_content' : 'other_modalities', 'modality_unsupported');
          continue;
        }
        if (!nested(item, responses ? ['type', 'id', 'status', 'role', 'content']
          : ['role', 'content', 'tool_calls', 'tool_call_id'], 'message_roles')) continue;
        const role = responses ? item.role || 'user' : item.role;
        if (!['user', 'assistant', 'system', 'developer', ...(responses ? [] : ['tool'])].includes(role)) {
          add('message_roles', 'condition_unverified', false);
        }
        if (!responses && (role === 'system' || role === 'developer')) {
          if (!messages || role === 'developer' || index !== 0 || ++systemCount > 1) {
            add('message_roles', 'role_priority_loss');
          }
          if (typeof item.content !== 'string') add('message_roles', 'condition_unverified', false);
        }
        const targetRole = role === 'tool' ? 'user' : role;
        if (messages && targetRole === previousRole && !(role === 'tool' && items[index - 1]?.role === 'tool')) {
          add('message_roles', 'turn_boundary_loss');
        }
        previousRole = targetRole;
        if (role === 'tool') {
          use('function_tools');
          if (!nonempty(item.tool_call_id) || (messages ? typeof item.content !== 'string' : !jsonResult(item.content))) {
            add('function_tools', 'tool_shape_invalid');
          }
        } else if (!(messages && role === 'assistant' && Array.isArray(item.tool_calls) &&
            item.tool_calls.length > 0 &&
            (item.content === '' || Array.isArray(item.content) && item.content.length === 0))) {
          checkParts(item.content, role, context);
        }
        if (present(item, 'tool_call_id') && role !== 'tool') add('function_tools', 'tool_shape_invalid');
        if (present(item, 'tool_calls')) {
          if (role !== 'assistant' || !Array.isArray(item.tool_calls)) add('function_tools', 'tool_shape_invalid');
          else item.tool_calls.forEach(call => checkToolCall(call, false, context));
          if (!responses && !messages && role === 'assistant' && !item.content && !item.tool_calls?.length) {
            add('message_roles', 'turn_boundary_loss');
          }
        }
        if (messages && role === 'assistant' && !item.content && !item.tool_calls?.length) {
          add('message_text', 'turn_boundary_loss');
        }
      }
    }
  }
}

module.exports = { checkMessages };
