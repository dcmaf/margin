import json
import unittest
from unittest.mock import MagicMock, patch

from llm import LLMClient


class TestLLMStream(unittest.TestCase):
    def test_stream_captures_finish_reason_and_flushes_thinking(self):
        client = LLMClient(model="test-model", is_thinking=True)

        # Simulate chunks ending in thinking due to length
        chunks = [
            b'data: {"choices": [{"delta": {"content": "<think>Deliberating pacing and character"}, "finish_reason": null}]}',
            b'data: {"choices": [{"delta": {"content": " voice carefully"}, "finish_reason": "length"}]}',
        ]

        mock_resp = MagicMock()
        mock_resp.iter_lines.return_value = chunks

        with patch("requests.post", return_value=mock_resp):
            stream = client.generate("sys", "user", stream=True)
            events = list(stream)

            # Both thinking parts should be emitted
            thinking_text = "".join(chunk for kind, chunk in events if kind == "thinking")
            self.assertIn("Deliberating pacing and character", thinking_text)
            self.assertIn("voice carefully", thinking_text)
            self.assertEqual(client.last_finish_reason, "length")

    def test_stream_normal_completion(self):
        client = LLMClient(model="test-model", is_thinking=True)

        chunks = [
            b'data: {"choices": [{"delta": {"content": "<think>Brief thought</think>{\\"status\\": \\"ok\\"}"}, "finish_reason": "stop"}]}',
        ]

        mock_resp = MagicMock()
        mock_resp.iter_lines.return_value = chunks

        with patch("requests.post", return_value=mock_resp):
            stream = client.generate("sys", "user", stream=True)
            events = list(stream)

            thinking_text = "".join(chunk for kind, chunk in events if kind == "thinking")
            content_text = "".join(chunk for kind, chunk in events if kind == "chunk")

            self.assertIn("Brief thought", thinking_text)
            self.assertEqual(content_text, '{"status": "ok"}')
            self.assertEqual(client.last_finish_reason, "stop")

    def _stream_timeout_for(self, client: LLMClient) -> tuple:
        mock_resp = MagicMock(status_code=200)
        mock_resp.iter_lines.return_value = [
            b'data: {"choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]}',
        ]
        with patch("requests.post", return_value=mock_resp) as mock_post:
            list(client.generate("sys", "user", stream=True))
        return mock_post.call_args.kwargs["timeout"]

    def test_stream_default_idle_timeout_is_180_seconds(self):
        client = LLMClient(model="test-model")
        self.assertEqual(self._stream_timeout_for(client), (15, 180))

    def test_stream_idle_timeout_is_capped_by_client_timeout(self):
        client = LLMClient(model="test-model", timeout=30)
        self.assertEqual(self._stream_timeout_for(client), (15, 30))

    def test_stream_inactivity_message_states_the_limit_used(self):
        import requests
        from llm import EndpointTimeout

        client = LLMClient(model="test-model", timeout=30)
        with patch("requests.post", side_effect=requests.exceptions.ReadTimeout("Read timed out")):
            with self.assertRaises(EndpointTimeout) as ctx:
                list(client.generate("sys", "user", stream=True))
        self.assertIn("AI endpoint timed out after 30s of inactivity", str(ctx.exception))

    def test_stream_connect_timeout_raises_endpoint_timeout(self):
        import requests
        from llm import EndpointTimeout

        client = LLMClient(model="test-model")
        with patch("requests.post", side_effect=requests.exceptions.ConnectTimeout("connect timed out")):
            with self.assertRaises(EndpointTimeout) as ctx:
                list(client.generate("sys", "user", stream=True))
        self.assertIn("could not connect within 15s", str(ctx.exception))
