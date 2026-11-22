"""
LMStudio client — OpenAI-compatible API with streaming support.
"""

from typing import Generator
import requests
import json
import config


class EndpointTimeout(RuntimeError):
    """The endpoint stopped sending data; retrying the same request blocking would only wait longer."""


# Seconds allowed to open the connection to a streaming endpoint.
STREAM_CONNECT_TIMEOUT_SECONDS = 15


class LLMClient:
    """Client for LMStudio's OpenAI-compatible API."""

    def __init__(
        self,
        model: str = None,
        temperature: float = None,
        base_url: str = None,
        api_key: str = None,
        is_thinking: bool = True,
        custom_opening_tags: list[str] = None,
        custom_closing_tags: list[str] = None,
        timeout: int = None,
    ):
        base_url = base_url or config.LMSTUDIO["base_url"]
        if base_url:
            base_url = base_url.rstrip("/")
            if not base_url.endswith("/v1"):
                base_url += "/v1"
        self.base_url = base_url
        self.model = model or config.LMSTUDIO["model"]
        self.temperature = temperature if temperature is not None else config.LMSTUDIO["temperature"]
        self.api_key = api_key
        self.is_thinking = is_thinking
        self.custom_opening_tags = custom_opening_tags or []
        self.custom_closing_tags = custom_closing_tags or []
        self.timeout = timeout if timeout is not None else getattr(config, "LLM_TIMEOUT_SECONDS", 900)
        self.last_usage = None
        self.last_thinking_output = None
        self.last_raw_content = None
        self.last_finish_reason = None
        self.last_model_used = self.model
        # Set once an endpoint rejects reasoning-control params so later calls skip them
        self.reasoning_params_unsupported = False

    def _is_venice(self) -> bool:
        return bool(getattr(self, "base_url", None)) and "venice" in str(self.base_url).lower()

    def _apply_reasoning(self, payload: dict, reasoning: str = None) -> bool:
        """Add provider-specific reasoning controls to payload.

        reasoning: None (model default), "low" (reduced effort) or "off" (disable thinking).
        Returns True when params were added, so callers can retry without them on a 400.
        """
        if not reasoning or self.reasoning_params_unsupported:
            return False
        if self._is_venice():
            vp = payload.setdefault("venice_parameters", {})
            if reasoning == "off":
                vp["disable_thinking"] = True
            else:
                payload["reasoning_effort"] = "low"
            return True
        if reasoning == "off":
            # Honoured by vLLM, SGLang, llama.cpp and LM Studio chat templates (Qwen3, GLM, DeepSeek)
            payload["chat_template_kwargs"] = {"enable_thinking": False, "thinking": False}
        else:
            payload["reasoning_effort"] = "low"
        return True

    def _strip_reasoning(self, payload: dict) -> None:
        payload.pop("reasoning_effort", None)
        payload.pop("chat_template_kwargs", None)
        vp = payload.get("venice_parameters")
        if isinstance(vp, dict):
            vp.pop("disable_thinking", None)

    def _stream_idle_limit(self) -> int:
        """Longest allowed silence in a streamed reply, capped by the client timeout when set."""
        limit = getattr(config, "LLM_STREAM_IDLE_TIMEOUT_SECONDS", 180)
        if isinstance(self.timeout, (int, float)) and self.timeout > 0:
            return min(limit, self.timeout)
        return limit

    def _inactivity_message(self, e: Exception) -> str:
        return f"AI endpoint timed out after {self._stream_idle_limit()}s of inactivity: {e}"

    def _post(self, url: str, headers: dict, payload: dict, reasoning_added: bool, **kwargs):
        """POST, retrying once without reasoning params if the endpoint rejects them."""
        response = requests.post(url, headers=headers, json=payload, **kwargs)
        if reasoning_added and response.status_code in (400, 422):
            response.close()
            self.reasoning_params_unsupported = True
            self._strip_reasoning(payload)
            response = requests.post(url, headers=headers, json=payload, **kwargs)
        return response

    def _extract_and_save_thinking(self, message_obj: dict) -> None:
        """Extract thinking/reasoning content and store in self.last_thinking_output and self.last_raw_content."""
        content = message_obj.get("content", "") or ""
        self.last_raw_content = content
        
        reasoning_content = message_obj.get("reasoning_content")
        if reasoning_content:
            self.last_thinking_output = str(reasoning_content)
            return

        import re
        m = re.search(r'<think>([\s\S]*?)</think>', content)
        if m:
            self.last_thinking_output = m.group(1).strip()
            return
            
        m_channel = re.search(r'<\|?channel\|?>([\s\S]*?)<[\|/]?channel[\|>]', content)
        if m_channel:
            self.last_thinking_output = m_channel.group(1).strip()
            return

        for op, cl in zip(self.custom_opening_tags, self.custom_closing_tags):
            m_custom = re.search(rf'{re.escape(op)}([\s\S]*?){re.escape(cl)}', content)
            if m_custom:
                self.last_thinking_output = m_custom.group(1).strip()
                return

        m_unclosed = re.search(r'<think>([\s\S]*)$', content)
        if m_unclosed:
            self.last_thinking_output = m_unclosed.group(1).strip()
            return

        self.last_thinking_output = None

    def generate(
        self,
        system_prompt: str,
        user_prompt: str,
        stream: bool = True,
        temperature: float = None,
        max_tokens: int = None,
        stop_event=None,
        reasoning: str = None,
    ) -> str:
        """Generate text with the LLM. Use streaming=True for real-time output."""
        url = f"{self.base_url}/chat/completions"

        headers = {"Content-Type": "application/json"}
        if getattr(self, "api_key", None):
            headers["Authorization"] = f"Bearer {self.api_key}"
            
        payload = {
            "model": self.model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "temperature": temperature or self.temperature,
            "stream": stream,
        }
        if stream:
            payload["stream_options"] = {"include_usage": True}
        if max_tokens is not None:
            payload["max_tokens"] = max_tokens
            payload["max_completion_tokens"] = max_tokens
        if self._is_venice():
            payload["venice_parameters"] = {
                "include_venice_system_prompt": False,
            }
        reasoning_added = self._apply_reasoning(payload, reasoning)

        if stream:
            return self._stream_generate(url, headers, payload, stop_event=stop_event, reasoning_added=reasoning_added)
        else:
            return self._blocking_generate(url, headers, payload, reasoning_added=reasoning_added)

    def _finalize_usage(self, payload: dict) -> None:
        """Ensure self.last_usage has non-zero token counts when content/prompts exist."""
        prompt_chars = sum(len(str(m.get("content") or "")) for m in payload.get("messages", []))
        completion_chars = len(self.last_thinking_output or "") + len(self.last_raw_content or "")
        est_prompt = max(1, int(round(prompt_chars / 3.8))) if prompt_chars > 0 else 0
        est_completion = max(1, int(round(completion_chars / 3.8))) if completion_chars > 0 else 0

        if not isinstance(self.last_usage, dict):
            self.last_usage = {
                "prompt_tokens": est_prompt,
                "completion_tokens": est_completion,
                "total_tokens": est_prompt + est_completion,
            }
        else:
            p_tok = self.last_usage.get("prompt_tokens") or 0
            c_tok = self.last_usage.get("completion_tokens") or 0
            if p_tok == 0 and est_prompt > 0:
                p_tok = est_prompt
            if c_tok == 0 and est_completion > 0:
                c_tok = est_completion
            t_tok = max(self.last_usage.get("total_tokens") or 0, p_tok + c_tok)
            self.last_usage = {
                **self.last_usage,
                "prompt_tokens": p_tok,
                "completion_tokens": c_tok,
                "total_tokens": t_tok,
            }

    def _blocking_generate(self, url: str, headers: dict, payload: dict, reasoning_added: bool = False) -> str:
        """Blocking (non-streaming) generation."""
        payload["stream"] = False
        response = self._post(url, headers, payload, reasoning_added, timeout=self.timeout)
        response.raise_for_status()
        data = response.json()
        self.last_usage = data.get("usage")
        self.last_model_used = data.get("model", self.model)
        choice = data["choices"][0]
        self.last_finish_reason = choice.get("finish_reason")
        msg_obj = choice["message"]
        self._extract_and_save_thinking(msg_obj)
        self._finalize_usage(payload)
        content = msg_obj.get("content", "")
        return self._clean_reasoning(content)

    def _stream_generate(self, url: str, headers: dict, payload: dict, stop_event=None, reasoning_added: bool = False) -> Generator[tuple[str, str], None, None]:
        """Streaming generation — yields content as it arrives.

        Handles both DeepSeek <|channel|> and Granite/standard <think>...</think>
        reasoning block styles. Supports auto/on/off thinking modes and custom tag pairs.
        """
        full_content = ""
        self.last_usage = None
        self.last_thinking_output = ""
        self.last_raw_content = ""
        self.last_finish_reason = None
        
        in_thinking = False
            
        thinking_buffer = ""
        pending = ""

        OPENING_TAGS = ["<|channel|>", "<think>"] + self.custom_opening_tags
        CLOSING_TAGS = [
            "<channel|>",
            "<|channel|>",
            "</channel|>",
            "|channel|>",
            "</think>",
        ] + self.custom_closing_tags

        # Longest tag determines lookahead length
        all_tags = OPENING_TAGS + CLOSING_TAGS
        MAX_TAG_LEN = max(len(tag) for tag in all_tags) if all_tags else 12

        def emit_thinking(t: str):
            self.last_thinking_output = (self.last_thinking_output or "") + t
            return ("thinking", t)

        def emit_chunk(c: str):
            self.last_raw_content = (self.last_raw_content or "") + c
            return ("chunk", c)

        response = None
        try:
            stream_timeout = (STREAM_CONNECT_TIMEOUT_SECONDS, self._stream_idle_limit())
            response = self._post(
                url, headers, payload, reasoning_added, stream=True, timeout=stream_timeout
            )
            response.raise_for_status()

            for chunk in response.iter_lines():
                if stop_event and stop_event.is_set():
                    response.close()
                    return
                if chunk:
                    chunk_str = chunk.decode("utf-8")
                    if not chunk_str.startswith("data: "):
                        # A keep-alive comment: tell the caller the stream is alive so its own
                        # time limits still run while the endpoint shows nothing
                        yield ("idle", "")
                    else:
                        data_str = chunk_str[6:].strip()
                        if data_str == "[DONE]":
                            break
                        try:
                            data = json.loads(data_str)
                            if "usage" in data and data["usage"]:
                                self.last_usage = data["usage"]
                            if "model" in data and data["model"]:
                                self.last_model_used = data["model"]
                            if "choices" in data and len(data["choices"]) > 0:
                                choice = data["choices"][0]
                                finish_reason = choice.get("finish_reason")
                                if finish_reason:
                                    self.last_finish_reason = finish_reason
                                delta = choice.get("delta", {})

                                # vLLM/LM Studio send reasoning_content; OpenRouter-style endpoints send reasoning
                                reasoning_content = delta.get("reasoning_content") or delta.get("reasoning") or ""
                                if not isinstance(reasoning_content, str):
                                    reasoning_content = ""
                                if not reasoning_content and not delta.get("content"):
                                    yield ("idle", "")
                                if reasoning_content:
                                    if self.is_thinking:
                                        yield emit_thinking(reasoning_content)
                                    else:
                                        full_content += reasoning_content
                                        yield emit_chunk(reasoning_content)

                                content = delta.get("content", "")
                                if content:
                                    if not self.is_thinking:
                                        full_content += content
                                        yield emit_chunk(content)
                                    else:
                                        text_to_process = content
                                        while text_to_process:
                                            if not in_thinking:
                                                pending += text_to_process
                                                text_to_process = ""
                                                earliest_idx = -1
                                                matched_open = None
                                                for open_tag in OPENING_TAGS:
                                                    idx = pending.find(open_tag)
                                                    if idx != -1 and (earliest_idx == -1 or idx < earliest_idx):
                                                        earliest_idx = idx
                                                        matched_open = open_tag

                                                if matched_open:
                                                    before = pending[:earliest_idx]
                                                    if before:
                                                        full_content += before
                                                        yield emit_chunk(before)
                                                    in_thinking = True
                                                    text_to_process = pending[earliest_idx + len(matched_open):]
                                                    pending = ""
                                                elif len(pending) > MAX_TAG_LEN:
                                                    safe = pending[:-MAX_TAG_LEN]
                                                    full_content += safe
                                                    yield emit_chunk(safe)
                                                    pending = pending[-MAX_TAG_LEN:]
                                            else:
                                                curr = thinking_buffer + text_to_process
                                                text_to_process = ""
                                                earliest_idx = -1
                                                matched_close = None
                                                for close_tag in CLOSING_TAGS:
                                                    idx = curr.find(close_tag)
                                                    if idx != -1 and (earliest_idx == -1 or idx < earliest_idx):
                                                        earliest_idx = idx
                                                        matched_close = close_tag

                                                if matched_close:
                                                    think_part = curr[:earliest_idx]
                                                    if think_part:
                                                        yield emit_thinking(think_part)
                                                    in_thinking = False
                                                    thinking_buffer = ""
                                                    text_to_process = curr[earliest_idx + len(matched_close):]
                                                elif len(curr) > MAX_TAG_LEN:
                                                    safe = curr[:-MAX_TAG_LEN]
                                                    yield emit_thinking(safe)
                                                    thinking_buffer = curr[-MAX_TAG_LEN:]
                                                else:
                                                    thinking_buffer = curr

                                # Note: Do not break immediately on finish_reason because OpenAI-compatible
                                # streaming with stream_options={"include_usage": True} emits a final usage
                                # chunk after the finish_reason chunk and before data: [DONE].
                        except json.JSONDecodeError:
                            continue

            # Flush any remaining lookahead or thinking buffer
            if in_thinking and thinking_buffer:
                yield emit_thinking(thinking_buffer)
                thinking_buffer = ""
            if pending and not in_thinking:
                full_content += pending
                yield emit_chunk(pending)
                pending = ""

        except requests.exceptions.ConnectTimeout as e:
            raise EndpointTimeout(
                f"AI endpoint could not connect within {STREAM_CONNECT_TIMEOUT_SECONDS}s: {e}"
            )
        except requests.exceptions.Timeout as e:
            raise EndpointTimeout(self._inactivity_message(e))
        except requests.exceptions.RequestException as e:
            # A read timeout mid-stream surfaces as a ConnectionError wrapping urllib3's ReadTimeoutError
            if "timed out" in str(e).lower():
                raise EndpointTimeout(self._inactivity_message(e))
            raise RuntimeError(f"LMStudio API error: {e}")
        finally:
            self._finalize_usage(payload)
            # Closing the generator early (e.g. a thinking circuit breaker) must also
            # drop the HTTP stream so the endpoint stops generating tokens.
            if response is not None:
                response.close()

    def generate_to_completion(
        self,
        system_prompt: str,
        user_prompt: str,
        temperature: float = None,
        max_tokens: int = None,
        reasoning: str = None,
        timeout: float = None,
    ) -> str:
        """Get full completion (blocking internally). `timeout` is in seconds
        and overrides the client default; callers with an overall deadline
        pass what is left of it."""
        url = f"{self.base_url}/chat/completions"
        headers = {"Content-Type": "application/json"}
        if getattr(self, "api_key", None):
            headers["Authorization"] = f"Bearer {self.api_key}"
            
        payload = {
            "model": self.model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "temperature": temperature or self.temperature,
            "stream": False,
        }
        if max_tokens is not None:
            payload["max_tokens"] = max_tokens
        reasoning_added = self._apply_reasoning(payload, reasoning)
        response = self._post(url, headers, payload, reasoning_added, timeout=timeout or self.timeout)
        response.raise_for_status()
        data = response.json()
        self.last_usage = data.get("usage")
        
        self.last_model_used = data.get("model", self.model)
        choice = data["choices"][0]
        self.last_finish_reason = choice.get("finish_reason")
        msg_obj = choice["message"]
        self._extract_and_save_thinking(msg_obj)
        self._finalize_usage(payload)
        content = msg_obj.get("content", "")
        return self._clean_reasoning(content)

    def generate_to_completion_with_history(
        self,
        messages: list[dict],
        temperature: float = None,
        max_tokens: int = None,
    ) -> str:
        """Get full completion with a pre-built history (blocking internally)."""
        url = f"{self.base_url}/chat/completions"
        headers = {"Content-Type": "application/json"}
        if getattr(self, "api_key", None):
            headers["Authorization"] = f"Bearer {self.api_key}"
            
        payload = {
            "model": self.model,
            "messages": messages,
            "temperature": temperature if temperature is not None else self.temperature,
            "stream": False,
        }
        if max_tokens is not None:
            payload["max_tokens"] = max_tokens
        response = requests.post(url, headers=headers, json=payload, timeout=self.timeout)
        response.raise_for_status()
        data = response.json()
        self.last_usage = data.get("usage")
        
        self.last_model_used = data.get("model", self.model)
        choice = data["choices"][0]
        self.last_finish_reason = choice.get("finish_reason")
        msg_obj = choice["message"]
        self._extract_and_save_thinking(msg_obj)
        self._finalize_usage(payload)
        content = msg_obj.get("content", "")
        return self._clean_reasoning(content)

    def generate_stream_with_history(
        self,
        messages: list[dict],
        temperature: float = None,
        max_tokens: int = None,
        stop_event=None,
    ):
        """Streaming generation with pre-built history."""
        url = f"{self.base_url}/chat/completions"
        headers = {"Content-Type": "application/json"}
        if getattr(self, "api_key", None):
            headers["Authorization"] = f"Bearer {self.api_key}"
        
        payload = {
            "model": self.model,
            "messages": messages,
            "temperature": temperature if temperature is not None else self.temperature,
            "stream": True,
            "stream_options": {"include_usage": True},
        }
        if max_tokens is not None:
            payload["max_tokens"] = max_tokens
        
        return self._stream_generate(url, headers, payload, stop_event=stop_event)

    def _clean_reasoning(self, text: str) -> str:
        if not self.is_thinking:
            return text

        # Always attempt to clean reasoning tags to be completely safe against 
        # hallucinations and environment variable caching issues.
        import re

        CLOSING_TAGS = [
            "<channel|>",      # DeepSeek standard closing
            "<|channel|>",     # Alternative DeepSeek
            "</channel|>",     # Malformed but seen in practice
            "|channel|>",      # Truncated variant
            "</think>",        # Standard HuggingFace/Granite style
        ] + self.custom_closing_tags

        # Use rfind to find the LAST closing tag. This handles cases where the model
        # outputs multiple reasoning blocks or restarts its thought process.
        last_idx = -1
        last_tag_len = 0
        for tag in CLOSING_TAGS:
            idx = text.rfind(tag)
            if idx > last_idx:
                last_idx = idx
                last_tag_len = len(tag)
                
        if last_idx != -1:
            text = text[last_idx + last_tag_len:].strip()
            
        # Fallback 1: strip native <think>...</think> tags and their inner content
        text = re.sub(r'<think>.*?</think>', '', text, flags=re.DOTALL)
        text = re.sub(r'<think>.*', '', text, flags=re.DOTALL)

        # Fallback 1b: strip custom tags
        for open_tag, close_tag in zip(self.custom_opening_tags, self.custom_closing_tags):
            escaped_open = re.escape(open_tag)
            escaped_close = re.escape(close_tag)
            text = re.sub(f'{escaped_open}.*?{escaped_close}', '', text, flags=re.DOTALL)
            text = re.sub(f'{escaped_open}.*', '', text, flags=re.DOTALL)
            
        # Fallback 2: strip any cleanly paired <...channel...> blocks that remain
        text = re.sub(r'<\|?channel\|?>.*?<[\|/]?channel[\|>]', '', text, flags=re.DOTALL)
        
        # Fallback 3: strip malformed greedy tags
        text = re.sub(r'<[\|/]?channel[\|>][^<]*', '', text, flags=re.DOTALL)

        text = text.strip()

        # Clean up stray bullet points or prefixes that were attached to the reasoning block
        # For example, if the model output `* <|channel|>thought...`, after stripping the tags
        # we are left with a leading `* ` followed by nothing or the actual content.
        text = re.sub(r'^[\*\-\+]\s*\n?', '', text)

        return text.strip()


def stream_print(generator):
    """Print streaming content to stdout in real-time."""
    for chunk in generator:
        print(chunk, end="", flush=True)
    print()


if __name__ == "__main__":
    client = LLMClient()
    print("Testing LMStudio connection...")
    try:
        result = client.generate_to_completion(
            system_prompt="You are a helpful assistant.",
            user_prompt="Say 'Hello, I'm working!' in exactly those words.",
            max_tokens=50,
        )
        print(f"Response: {result}")
    except Exception as e:
        print(f"Error: {e}")