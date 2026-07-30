FROM node:20-alpine

WORKDIR /app

COPY package*.json ./
RUN npm install --production

COPY . .

# Create sessions directory
RUN mkdir -p /app/sessions

EXPOSE 3001

CMD ["node", "server.js"]
