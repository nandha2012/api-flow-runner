#!/usr/bin/env node
import axios from "axios";
import dotenv from "dotenv";
import fs from "fs";
import jsonpath from "jsonpath";
import https from "https";

dotenv.config();

/* ---------------------------
   Helpers
---------------------------- */

function parseInput(inputArg) {
  if (!inputArg) {
    throw new Error("No flow input provided.");
  }

  // 1️⃣ If piped via STDIN
  if (inputArg === "--stdin") {
    const stdinBuffer = fs.readFileSync(0, "utf-8").trim();
    return smartParse(stdinBuffer);
  }

  // 2️⃣ If file exists
  if (fs.existsSync(inputArg)) {
    const fileContent = fs.readFileSync(inputArg, "utf-8");
    return smartParse(fileContent);
  }

  // 3️⃣ Otherwise treat as string
  return smartParse(inputArg);
}

function smartParse(content) {
  let parsed;

  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error("Invalid JSON provided.");
  }

  // If it is stringified JSON → parse again
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      throw new Error("Invalid stringified JSON.");
    }
  }

  if (!parsed.steps || !Array.isArray(parsed.steps)) {
    throw new Error("Invalid flow format: missing steps array.");
  }

  return parsed;
}

function interpolate(obj, variables) {
  const str = JSON.stringify(obj);
  return JSON.parse(
    str.replace(/{{(.*?)}}/g, (_, key) => {
      if (variables[key] !== undefined) return variables[key];
      if (process.env[key] !== undefined) return process.env[key];
      return "";
    })
  );
}

function maskHeaders(headers = {}) {
  const masked = { ...headers };
  const sensitive = ["authorization", "cookie", "set-cookie"];

  Object.keys(masked).forEach(key => {
    if (sensitive.includes(key.toLowerCase())) {
      masked[key] = "****MASKED****";
    }
  });

  return masked;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/* ---------------------------
   Execute Step
---------------------------- */

async function executeStep(step, variables, config) {
  const request = interpolate(step, variables);
  const start = Date.now();

  let attempt = 0;
  let lastError = null;

  while (attempt <= config.retries) {
    try {
      const httpsAgent = new https.Agent({ 
        rejectUnauthorized: !config.insecure 
      });

      const response = await axios({
        method: request.method,
        url: request.url,
        headers: request.headers,
        data: request.body,
        timeout: config.timeout,
        validateStatus: () => true,
        httpsAgent
      });

      const durationMs = Date.now() - start;
      const success = response.status >= 200 && response.status < 300;

      return {
        success,
        status: response.status,
        durationMs,
        response: {
          headers: maskHeaders(response.headers),
          body: response.data
        }
      };

    } catch (err) {
      lastError = err;
      attempt++;
      if (attempt <= config.retries) {
        await sleep(config.retryDelay);
      }
    }
  }

  return {
    success: false,
    error: lastError?.message || "Unknown error"
  };
}

/* ---------------------------
   Variable Updates & Conditions
---------------------------- */

function updateVariables(variables, updateExpressions) {
  const updated = { ...variables };
  
  for (const [varName, expr] of Object.entries(updateExpressions)) {
    try {
      // Create a safe evaluation context with current variables
      const evalContext = { ...variables };
      const evalFunc = new Function(...Object.keys(evalContext), `return ${expr}`);
      updated[varName] = evalFunc(...Object.values(evalContext));
    } catch (err) {
      console.warn(`⚠️  Failed to update variable '${varName}': ${err.message}`);
    }
  }
  
  return updated;
}

function evaluateCondition(condition, variables) {
  try {
    const evalContext = { ...variables };
    const evalFunc = new Function(...Object.keys(evalContext), `return ${condition}`);
    return evalFunc(...Object.values(evalContext));
  } catch (err) {
    console.warn(`⚠️  Failed to evaluate condition '${condition}': ${err.message}`);
    return false;
  }
}

/* ---------------------------
   Flow Runner
---------------------------- */

async function runFlow(flow) {
  const config = {
    timeout: flow.timeout || 10000,
    retries: flow.retries || 0,
    retryDelay: flow.retryDelay || 1000,
    maxIterations: flow.maxIterations || 100,
    insecure: flow.insecure || false
  };

  let variables = { ...(flow.variables || {}) };
  const stepsMap = Object.fromEntries(
    flow.steps.map(step => [step.id, step])
  );

  let currentStep = flow.steps[0];
  const results = [];
  let overallSuccess = true;
  let iterations = 0;

  while (currentStep && iterations < config.maxIterations) {
    iterations++;
    console.log(`▶ Running: ${currentStep.name} (iteration ${iterations})`);
    console.log(`  Variables:`, JSON.stringify(variables, null, 2));

    const result = await executeStep(currentStep, variables, config);

    // Save variables from response
    if (result.success && currentStep.save) {
      for (const [varName, jsonPathExpr] of Object.entries(currentStep.save)) {
        const value = jsonpath.query(
          result.response.body,
          jsonPathExpr
        )[0];
        variables[varName] = value;
        console.log(`  Saved: ${varName} = ${JSON.stringify(value)}`);
      }
    }

    // Update variables with expressions
    if (result.success && currentStep.updateVariables) {
      variables = updateVariables(variables, currentStep.updateVariables);
      console.log(`  Updated variables:`, JSON.stringify(variables, null, 2));
    }

    results.push({
      step: currentStep.name,
      iteration: iterations,
      ...result
    });

    if (!result.success) {
      overallSuccess = false;
    }

    // Determine next step
    let nextStepId = null;

    // 1. Check for conditional routing (next.condition)
    if (result.success && currentStep.next) {
      if (currentStep.next.condition) {
        const conditionMet = evaluateCondition(currentStep.next.condition, variables);
        console.log(`  Condition '${currentStep.next.condition}' = ${conditionMet}`);
        nextStepId = conditionMet ? currentStep.next.true : currentStep.next.false;
      } else {
        // Simple next without condition
        nextStepId = currentStep.next;
      }
    }
    // 2. Fallback to onSuccess/onFailure
    else if (result.success && currentStep.onSuccess) {
      nextStepId = currentStep.onSuccess;
    } else if (!result.success && currentStep.onFailure) {
      nextStepId = currentStep.onFailure;
    }

    // Resolve next step
    if (nextStepId === null) {
      console.log(`  ✓ Flow complete`);
      break;
    }

    currentStep = stepsMap[nextStepId];
    if (!currentStep) {
      console.warn(`⚠️  Next step '${nextStepId}' not found. Stopping.`);
      break;
    }
  }

  if (iterations >= config.maxIterations) {
    console.warn(`⚠️  Max iterations (${config.maxIterations}) reached. Stopping.`);
  }

  return { overallSuccess, results, iterations, variables };
}

/* ---------------------------
   CLI Entry
---------------------------- */

(async () => {
  try {
    const inputArg = process.argv[2];
    const flow = parseInput(inputArg);

    const output = await runFlow(flow);

    console.log(JSON.stringify(output, null, 2));
    process.exit(output.overallSuccess ? 0 : 1);

  } catch (err) {
    console.error("Fatal Error:", err.message);
    process.exit(1);
  }
})();


