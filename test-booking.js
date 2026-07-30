import fetch from 'node-fetch';

const GATEWAY_URL = 'http://localhost:3001';

async function testWebhook() {
  console.log('Sending mock Supabase INSERT webhook to Baileys Gateway...');

  const mockSupabasePayload = {
    type: 'INSERT',
    record: {
      id: 'app-123',
      branch_id: 'branch-north',
      client_name: 'John Doe',
      client_phone: '+14155552671', // Replace with your phone number for testing
      service_name: 'Haircut & Styling',
      appointment_date: new Date(Date.now() + 86400000).toISOString(),
      status: 'confirmed'
    }
  };

  const response = await fetch(`${GATEWAY_URL}/api/supabase-webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(mockSupabasePayload)
  });

  const data = await response.json();
  console.log('Gateway Response:', data);
}

testWebhook();
