'use strict';

const { object, nonempty, only, present } = require('./shared');

function checkToolCall(call, responseItem, { messages, add, use, nested }) {
  use('function_tools');
  if (!nested(call, responseItem ? ['type', 'id', 'status', 'call_id', 'name', 'arguments']
    : ['type', 'id', 'function'], 'function_tools')) return;
  const fn = responseItem ? call : call.function;
  if (!responseItem) nested(fn, ['name', 'arguments'], 'function_tools');
  if ((!responseItem && call.type !== 'function') ||
      !nonempty(responseItem ? call.call_id : call.id) || !nonempty(fn?.name)) {
    add('function_tools', 'tool_shape_invalid');
  }
  // The wire adapter JSON-encodes object arguments but Responses->Chat
  // defaults empty arguments. Do not approve malformed or empty call payloads.
  if (!nonempty(fn?.arguments) && !(object(fn?.arguments) && !responseItem)) {
    add('function_tools', 'tool_shape_invalid');
  }
  if (messages && nonempty(fn?.arguments)) {
    try {
      if (!object(JSON.parse(fn.arguments))) add('function_tools', 'tool_shape_invalid');
    } catch { add('function_tools', 'tool_shape_invalid'); }
  }
}

function checkTools(body, { messages, responses, add, use, nested }) {
  if (present(body, 'tools')) {
    use('function_tools');
    if (!Array.isArray(body.tools)) add('function_tools', 'tool_shape_invalid');
    else for (const tool of body.tools) {
      if (tool?.type !== 'function') { add('hosted_tools', 'translator_rejected'); continue; }
      nested(tool, responses ? ['type', 'name', 'description', 'parameters', 'strict']
        : ['type', 'function'], 'function_tools');
      const fn = responses ? tool : tool.function;
      if (!responses) nested(fn, ['name', 'description', 'parameters', 'strict'], 'function_tools');
      if (!nonempty(fn?.name) || (fn.description !== undefined && typeof fn.description !== 'string') ||
          (fn.strict !== undefined && typeof fn.strict !== 'boolean') ||
          (fn.parameters !== undefined && !object(fn.parameters))) add('function_tools', 'tool_shape_invalid');
      if (messages && fn?.parameters === undefined) add('function_tools', 'condition_unverified', false);
    }
  }
  if (present(body, 'tool_choice')) {
    use('tool_choice');
    const choice = body.tool_choice;
    const valid = ['auto', 'none', 'required'].includes(choice) ||
      (responses ? only(choice, ['type', 'name']) && choice.type === 'function' && nonempty(choice.name)
        : only(choice, ['type', 'function']) && choice.type === 'function' &&
          only(choice.function, ['name']) && nonempty(choice.function.name));
    if (!valid || (messages && !body.tools?.length && !['auto', 'none'].includes(choice))) {
      add('tool_choice', 'tool_choice_invalid');
    }
  }
  if (present(body, 'parallel_tool_calls')) {
    use('parallel_tool_calls');
    if (typeof body.parallel_tool_calls !== 'boolean') add('parallel_tool_calls', 'condition_unverified', false);
    if (messages && (body.parallel_tool_calls === true ||
        (body.parallel_tool_calls === false && (!body.tools?.length || body.tool_choice === 'none')))) {
      add('parallel_tool_calls', 'parallel_enablement_unverified', false);
    }
  }
}

module.exports = { checkToolCall, checkTools };
